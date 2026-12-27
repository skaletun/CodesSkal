use crate::{Rect, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
use serde_json::{Value, json};
use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;
use std::time::Duration;
use windows::Win32::{
    Foundation::{HWND, LPARAM, RECT},
    Graphics::Gdi::*,
    System::{Com::*, Threading::*},
    UI::{Accessibility::*, HiDpi::*, WindowsAndMessaging::*},
};
use windows::core::{BOOL, BSTR};

pub fn configure_dpi() {
    // Screenshots, UI Automation and pointer input must share physical pixel coordinates.
    unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

pub fn screen() -> Result<Rect> {
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    if width <= 0 || height <= 0 {
        return Err("Рабочий стол недоступен.".into());
    }
    Ok(Rect {
        left: 0,
        top: 0,
        width,
        height,
    })
}

fn rect(bounds: RECT) -> Rect {
    Rect {
        left: bounds.left,
        top: bounds.top,
        width: bounds.right - bounds.left,
        height: bounds.bottom - bounds.top,
    }
}

fn foreground() -> HWND {
    unsafe { GetForegroundWindow() }
}

fn valid_window(handle: HWND) -> bool {
    !handle.is_invalid()
        && unsafe { IsWindow(Some(handle)).as_bool() && IsWindowVisible(handle).as_bool() }
}

fn window_handle(target: &str) -> Result<HWND> {
    let handle = if target == "active" {
        foreground()
    } else {
        HWND(target.parse::<usize>().unwrap_or_default() as *mut c_void)
    };
    if !valid_window(handle) || unsafe { GetAncestor(handle, GA_ROOT) } != handle {
        return Err("Окно больше недоступно. Запросите новый список окон.".into());
    }
    Ok(handle)
}

fn window_details(handle: HWND, active: HWND) -> Result<Value> {
    let mut title = [0u16; 512];
    let length = unsafe { GetWindowTextW(handle, &mut title) } as usize;
    let title: String = String::from_utf16_lossy(&title[..length])
        .trim()
        .chars()
        .take(160)
        .collect();
    let mut bounds = RECT::default();
    unsafe { GetWindowRect(handle, &mut bounds)? };
    let bounds = rect(bounds);
    if bounds.width <= 0 || bounds.height <= 0 {
        return Err("Выбранное окно находится за пределами области захвата.".into());
    }
    Ok(
        json!({ "id": (handle.0 as usize).to_string(), "title": title, "bounds": bounds, "active": handle == active }),
    )
}

pub fn windows() -> Result<Value> {
    unsafe extern "system" fn collect(handle: HWND, data: LPARAM) -> BOOL {
        // EnumWindows calls back synchronously while the vector is still alive.
        unsafe { &mut *(data.0 as *mut Vec<HWND>) }.push(handle);
        true.into()
    }
    let active = foreground();
    let mut handles = Vec::new();
    if !active.is_invalid() {
        handles.push(active);
    }
    unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut handles as *mut Vec<HWND>) as isize),
        )?
    };
    let windows: Vec<_> = handles
        .into_iter()
        .enumerate()
        .filter(|(index, handle)| (*index == 0 || *handle != active) && valid_window(*handle))
        .filter_map(|(_, handle)| window_details(handle, active).ok())
        .filter(|window| {
            window["title"]
                .as_str()
                .is_some_and(|title| !title.is_empty())
        })
        .take(40)
        .collect();
    Ok(json!(windows))
}

pub fn window(target: &str, focus: bool) -> Result<Value> {
    let handle = window_handle(target)?;
    let mut active = foreground();
    if focus && handle != active {
        unsafe {
            if IsIconic(handle).as_bool() {
                let _ = ShowWindowAsync(handle, SW_RESTORE);
            }
            if !SetForegroundWindow(handle).as_bool() && !active.is_invalid() {
                // AttachThreadInput requires a message queue for both threads.
                let mut message = MSG::default();
                let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
                let foreground_thread = GetWindowThreadProcessId(active, None);
                let own_thread = GetCurrentThreadId();
                if AttachThreadInput(own_thread, foreground_thread, true).as_bool() {
                    let _ = BringWindowToTop(handle);
                    let _ = SetForegroundWindow(handle);
                    let _ = AttachThreadInput(own_thread, foreground_thread, false);
                }
            }
        }
        for _ in 0..4 {
            active = foreground();
            if active == handle {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        if active != handle {
            return Err("Не удалось вывести выбранное окно на передний план.".into());
        }
    }
    window_details(handle, active)
}

struct Surface {
    source: HDC,
    target: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            if !self.previous.is_invalid() {
                SelectObject(self.target, self.previous);
            }
            if !self.bitmap.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            }
            if !self.target.is_invalid() {
                let _ = DeleteDC(self.target);
            }
            if !self.source.is_invalid() {
                ReleaseDC(None, self.source);
            }
        }
    }
}

pub fn capture(region: Option<Rect>, max_width: u16, quality: u8) -> Result<Value> {
    let region = match region {
        Some(region) => region,
        None => screen()?,
    };
    if !(1..=16_384).contains(&region.width) || !(1..=16_384).contains(&region.height) {
        return Err("Неподдерживаемый размер области захвата.".into());
    }
    let width = region.width.min(i32::from(max_width.clamp(1, 4096)));
    let height = ((f64::from(region.height) * f64::from(width) / f64::from(region.width)).round()
        as i32)
        .max(1);
    if i64::from(width) * i64::from(height) > 16_777_216 {
        return Err("Область захвата слишком велика.".into());
    }
    let mut pixels = null_mut();
    let mut jpeg = Vec::new();
    {
        let mut surface = Surface {
            source: unsafe { GetDC(None) },
            target: HDC::default(),
            bitmap: HBITMAP::default(),
            previous: HGDIOBJ::default(),
        };
        if surface.source.is_invalid() {
            return Err("Не удалось открыть рабочий стол для захвата.".into());
        }
        unsafe {
            surface.target = CreateCompatibleDC(Some(surface.source));
            if surface.target.is_invalid() {
                return Err("Не удалось создать контекст захвата.".into());
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            surface.bitmap = CreateDIBSection(
                Some(surface.source),
                &info,
                DIB_RGB_COLORS,
                &mut pixels,
                None,
                0,
            )?;
            surface.previous = SelectObject(surface.target, HGDIOBJ(surface.bitmap.0));
            if pixels.is_null() || surface.previous.is_invalid() {
                return Err("Не удалось подготовить буфер захвата.".into());
            }
            let rop = ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0);
            if width == region.width {
                BitBlt(
                    surface.target,
                    0,
                    0,
                    width,
                    height,
                    Some(surface.source),
                    region.left,
                    region.top,
                    rop,
                )?;
            } else {
                SetStretchBltMode(surface.target, HALFTONE);
                StretchBlt(
                    surface.target,
                    0,
                    0,
                    width,
                    height,
                    Some(surface.source),
                    region.left,
                    region.top,
                    region.width,
                    region.height,
                    rop,
                )
                .ok()?;
            }
            GdiFlush().ok()?;
            // The DIB is top-down BGRA with a 4-byte stride per pixel and remains owned by surface.
            let data =
                std::slice::from_raw_parts(pixels.cast::<u8>(), (width * height * 4) as usize);
            let mut encoder = Encoder::new(&mut jpeg, quality.clamp(1, 100));
            encoder.set_sampling_factor(SamplingFactor::F_2_2);
            encoder.encode(data, width as u16, height as u16, ColorType::Bgra)?;
        }
    }
    Ok(json!({
        "width": width, "height": height, "screenWidth": region.width, "screenHeight": region.height,
        "base64": STANDARD.encode(jpeg)
    }))
}

struct Com;

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub struct Automation {
    client: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    condition: IUIAutomationCondition,
    // Drop the COM interfaces before uninitializing their apartment.
    _com: Com,
}

impl Automation {
    pub fn new() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let com = Com;
            let client: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
            let cache = client.CreateCacheRequest()?;
            cache.SetAutomationElementMode(AutomationElementMode_None)?;
            for property in [
                UIA_NamePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_ControlTypePropertyId,
                UIA_HasKeyboardFocusPropertyId,
            ] {
                cache.AddProperty(property)?;
            }
            let visible =
                client.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &false.into())?;
            let enabled = client.CreatePropertyCondition(UIA_IsEnabledPropertyId, &true.into())?;
            let unnamed =
                client.CreatePropertyCondition(UIA_NamePropertyId, &BSTR::new().into())?;
            let named = client.CreateNotCondition(&unnamed)?;
            let condition = client.CreateAndConditionFromNativeArray(&[
                Some(visible),
                Some(enabled),
                Some(named),
            ])?;
            Ok(Self {
                client,
                cache,
                condition,
                _com: com,
            })
        }
    }

    pub fn elements(&self, target: &str) -> Result<Value> {
        let handle = window_handle(target)?;
        unsafe {
            let root = self.client.ElementFromHandle(handle)?;
            let items =
                root.FindAllBuildCache(TreeScope_Descendants, &self.condition, &self.cache)?;
            let mut result = Vec::new();
            for index in 0..items.Length()?.min(120) {
                let Ok(item) = items.GetElement(index) else {
                    continue;
                };
                let (Ok(name), Ok(bounds)) = (item.CachedName(), item.CachedBoundingRectangle())
                else {
                    continue;
                };
                let bounds = rect(bounds);
                let name: String = name.to_string().trim().chars().take(140).collect();
                if name.is_empty() || bounds.width <= 0 || bounds.height <= 0 {
                    continue;
                }
                let role = item
                    .CachedControlType()
                    .map(control_type_name)
                    .unwrap_or("Custom");
                let focused = item
                    .CachedHasKeyboardFocus()
                    .is_ok_and(|value| value.as_bool());
                result.push(
                    json!({ "name": name, "role": role, "bounds": bounds, "focused": focused }),
                );
            }
            Ok(json!(result))
        }
    }
}

fn control_type_name(id: UIA_CONTROLTYPE_ID) -> &'static str {
    // The Windows UI Automation control type IDs form a contiguous range starting at Button.
    const NAMES: [&str; 41] = [
        "Button",
        "Calendar",
        "CheckBox",
        "ComboBox",
        "Edit",
        "Hyperlink",
        "Image",
        "ListItem",
        "List",
        "Menu",
        "MenuBar",
        "MenuItem",
        "ProgressBar",
        "RadioButton",
        "ScrollBar",
        "Slider",
        "Spinner",
        "StatusBar",
        "Tab",
        "TabItem",
        "Text",
        "ToolBar",
        "ToolTip",
        "Tree",
        "TreeItem",
        "Custom",
        "Group",
        "Thumb",
        "DataGrid",
        "DataItem",
        "Document",
        "SplitButton",
        "Window",
        "Pane",
        "Header",
        "HeaderItem",
        "Table",
        "TitleBar",
        "Separator",
        "SemanticZoom",
        "AppBar",
    ];
    let index = i64::from(id.0) - i64::from(UIA_ButtonControlTypeId.0);
    NAMES.get(index as usize).copied().unwrap_or("Custom")
}
