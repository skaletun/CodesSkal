use crate::{Rect, Result, desktop};
use serde::Deserialize;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::POINT,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Speed {
    Slow,
    Normal,
    Fast,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    #[serde(rename = "type")]
    kind: Kind,
    x: Option<f64>,
    y: Option<f64>,
    to_x: Option<f64>,
    to_y: Option<f64>,
    amount: Option<f64>,
    button: Option<String>,
    direction: Option<String>,
    key: Option<String>,
    keys: Option<Vec<String>>,
    text: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Move,
    Click,
    DoubleClick,
    RightClick,
    MiddleClick,
    Drag,
    Scroll,
    Type,
    Key,
    Hotkey,
    Wait,
}

fn check(cancelled: &AtomicBool) -> Result<()> {
    if cancelled.load(Ordering::Acquire) {
        Err("Действие отменено.".into())
    } else {
        Ok(())
    }
}

fn pause(duration_ms: u64, cancelled: &AtomicBool) -> Result<()> {
    let until = Instant::now() + Duration::from_millis(duration_ms);
    loop {
        check(cancelled)?;
        let remaining = until.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        std::thread::sleep(remaining.min(Duration::from_millis(12)));
    }
}

fn send(inputs: &[INPUT]) -> Result<()> {
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) } as usize;
    if sent == inputs.len() {
        Ok(())
    } else {
        Err("Windows не приняла ввод. Проверьте, что целевое окно доступно и запущено с теми же правами.".into())
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                mouseData: data as u32,
                ..Default::default()
            },
        },
    }
}

fn key_event(key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn button(name: Option<&str>) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match name {
        Some("right") => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        Some("middle") => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    }
}

fn key_code(name: &str) -> Result<VIRTUAL_KEY> {
    let name = name.trim().to_ascii_uppercase();
    let code = match name.as_str() {
        "ENTER" | "RETURN" => VK_RETURN,
        "ESC" | "ESCAPE" => VK_ESCAPE,
        "TAB" => VK_TAB,
        "SPACE" => VK_SPACE,
        "BACKSPACE" => VK_BACK,
        "DELETE" | "DEL" => VK_DELETE,
        "INSERT" | "INS" => VK_INSERT,
        "HOME" => VK_HOME,
        "END" => VK_END,
        "PAGEUP" | "PGUP" => VK_PRIOR,
        "PAGEDOWN" | "PGDN" => VK_NEXT,
        "UP" => VK_UP,
        "DOWN" => VK_DOWN,
        "LEFT" => VK_LEFT,
        "RIGHT" => VK_RIGHT,
        "CTRL" | "CONTROL" | "LCTRL" | "LEFTCONTROL" => VK_LCONTROL,
        "RCTRL" | "RIGHTCONTROL" => VK_RCONTROL,
        "SHIFT" | "LSHIFT" | "LEFTSHIFT" => VK_LSHIFT,
        "RSHIFT" | "RIGHTSHIFT" => VK_RSHIFT,
        "ALT" | "OPTION" | "LALT" | "LEFTALT" => VK_LMENU,
        "RALT" | "RIGHTALT" => VK_RMENU,
        "META" | "WIN" | "WINDOWS" | "CMD" | "COMMAND" | "SUPER" | "LEFTMETA" => VK_LWIN,
        "RIGHTMETA" => VK_RWIN,
        "PLUS" | "ADD" => VK_ADD,
        "MINUS" => VK_OEM_MINUS,
        "COMMA" => VK_OEM_COMMA,
        "PERIOD" | "DOT" => VK_OEM_PERIOD,
        "SLASH" => VK_OEM_2,
        "BACKSLASH" => VK_OEM_5,
        "SEMICOLON" => VK_OEM_1,
        "QUOTE" => VK_OEM_7,
        "EQUAL" => VK_OEM_PLUS,
        "PRINTSCREEN" | "PRINT" => VK_SNAPSHOT,
        "CAPSLOCK" => VK_CAPITAL,
        "NUM_LOCK" | "NUMLOCK" => VK_NUMLOCK,
        "SCROLLLOCK" => VK_SCROLL,
        "PAUSE" => VK_PAUSE,
        _ => {
            if let Some(number) = name
                .strip_prefix('F')
                .and_then(|value| value.parse::<u16>().ok())
                && (1..=24).contains(&number)
            {
                return Ok(VIRTUAL_KEY(VK_F1.0 + number - 1));
            }
            if let Some(digit) = name.strip_prefix("NUM").filter(|value| value.len() == 1) {
                return key_code(digit);
            }
            if let Some(number) = name
                .strip_prefix("NUMPAD")
                .and_then(|value| value.parse::<u16>().ok())
                && number <= 9
            {
                return Ok(VIRTUAL_KEY(VK_NUMPAD0.0 + number));
            }
            if let [character] = name.as_bytes() {
                if character.is_ascii_alphanumeric() {
                    return Ok(VIRTUAL_KEY(u16::from(*character)));
                }
                let mapped = unsafe { VkKeyScanW(u16::from(*character)) };
                if mapped != -1 {
                    return Ok(VIRTUAL_KEY(mapped as u16 & 0xFF));
                }
            }
            return Err(format!("Неизвестная клавиша: {name}").into());
        }
    };
    Ok(code)
}

fn virtual_event(key: VIRTUAL_KEY, up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(u32::from(key.0), MAPVK_VK_TO_VSC_EX) };
    let mut flags = KEYBD_EVENT_FLAGS::default();
    if scan & 0xFF00 == 0xE000 {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    key_event(key, (scan & 0xFF) as u16, flags)
}

fn press_keys(keys: &[String], cancelled: &AtomicBool) -> Result<()> {
    if keys.is_empty() {
        return Err("Не указаны клавиши.".into());
    }
    let keys = keys
        .iter()
        .map(|name| key_code(name))
        .collect::<Result<Vec<_>>>()?;
    let pressed: Vec<_> = keys.iter().map(|&key| virtual_event(key, false)).collect();
    let released: Vec<_> = keys
        .iter()
        .rev()
        .map(|&key| virtual_event(key, true))
        .collect();
    check(cancelled)?;
    let result = send(&pressed).and_then(|()| pause(18, cancelled));
    let release = send(&released);
    result.and(release)
}

fn type_text(text: &str, cancelled: &AtomicBool) -> Result<()> {
    // Send UTF-16 directly so typing doesn't replace, read or restore the user's clipboard.
    let mut batch = Vec::with_capacity(64);
    let text = text.replace("\r\n", "\r").replace('\n', "\r");
    for (index, character) in text.chars().enumerate() {
        for unit in character.encode_utf16(&mut [0; 2]) {
            batch.extend([
                key_event(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE),
                key_event(VIRTUAL_KEY(0), *unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            ]);
        }
        if index % 16 == 15 {
            check(cancelled)?;
            send(&batch)?;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        check(cancelled)?;
        send(&batch)?;
    }
    Ok(())
}

fn point(x: Option<f64>, y: Option<f64>, bounds: Rect) -> (i32, i32) {
    let pixel = |coord: Option<f64>, size: i32, offset: i32| {
        let n = (coord.unwrap_or_default().clamp(0.0, 1000.0) * f64::from(size) / 1000.0).round()
            as i32;
        offset.saturating_add(n.clamp(0, size - 1))
    };
    (
        pixel(x, bounds.width, bounds.left),
        pixel(y, bounds.height, bounds.top),
    )
}

fn set_cursor((x, y): (i32, i32)) -> Result<()> {
    unsafe { SetCursorPos(x, y)? };
    Ok(())
}

fn interpolate(from: (i32, i32), to: (i32, i32), progress: f64) -> (i32, i32) {
    let axis = |from: i32, to: i32| {
        (f64::from(from) + (f64::from(to) - f64::from(from)) * progress).round() as i32
    };
    (axis(from.0, to.0), axis(from.1, to.1))
}

fn move_cursor(to: (i32, i32), speed: &Speed, cancelled: &AtomicBool) -> Result<()> {
    let rate = match speed {
        Speed::Fast => return set_cursor(to),
        Speed::Slow => 420.0,
        Speed::Normal => 1500.0,
    };
    let mut cursor = POINT::default();
    unsafe { GetCursorPos(&mut cursor)? };
    let from = (cursor.x, cursor.y);
    let distance = (f64::from(to.0) - f64::from(from.0)).hypot(f64::from(to.1) - f64::from(from.1));
    if distance < 1.0 {
        return Ok(());
    }
    let duration = (distance * 1000.0 / rate).clamp(60.0, 950.0);
    let steps = ((duration / 18.0).round() as u32).clamp(3, 36);
    let start = Instant::now();
    for step in 1..=steps {
        check(cancelled)?;
        let progress = f64::from(step) / f64::from(steps);
        set_cursor(interpolate(from, to, 1.0 - (1.0 - progress).powi(3)))?;
        if step < steps {
            let elapsed = start.elapsed().as_millis() as u64;
            pause(
                ((duration * progress) as u64).saturating_sub(elapsed),
                cancelled,
            )?;
        }
    }
    Ok(())
}

pub fn execute(
    action: Action,
    bounds: Option<Rect>,
    speed: Speed,
    cancelled: &AtomicBool,
) -> Result<()> {
    check(cancelled)?;
    let bounds = match bounds {
        Some(bounds) if bounds.width > 0 && bounds.height > 0 => bounds,
        Some(_) => return Err("Недопустимый размер области ввода.".into()),
        None => desktop::screen()?,
    };
    let from = point(action.x, action.y, bounds);
    let position = || {
        if action.x.is_some() && action.y.is_some() {
            set_cursor(from)?;
        }
        check(cancelled)
    };
    match action.kind {
        Kind::Move => move_cursor(from, &speed, cancelled),
        Kind::Click | Kind::DoubleClick | Kind::RightClick | Kind::MiddleClick => {
            position()?;
            let name = match action.kind {
                Kind::RightClick => Some("right"),
                Kind::MiddleClick => Some("middle"),
                _ => action.button.as_deref(),
            };
            let (down, up) = button(name);
            let events = [mouse(down, 0), mouse(up, 0), mouse(down, 0), mouse(up, 0)];
            let count = if matches!(action.kind, Kind::DoubleClick) {
                4
            } else {
                2
            };
            let result = send(&events[..count]);
            if result.is_err() {
                let _ = send(&[mouse(up, 0)]);
            }
            result
        }
        Kind::Drag => {
            let to = point(action.to_x, action.to_y, bounds);
            move_cursor(from, &speed, cancelled)?;
            check(cancelled)?;
            let (down, up) = button(action.button.as_deref());
            send(&[mouse(down, 0)])?;
            let drag = (|| {
                for step in 1..=18 {
                    pause(if matches!(speed, Speed::Fast) { 5 } else { 12 }, cancelled)?;
                    set_cursor(interpolate(
                        from,
                        to,
                        1.0 - (1.0 - f64::from(step) / 18.0).powi(2),
                    ))?;
                }
                Ok(())
            })();
            let release = send(&[mouse(up, 0)]);
            drag.and(release)
        }
        Kind::Scroll => {
            position()?;
            let amount = action.amount.unwrap_or(3.0).abs().round().clamp(1.0, 25.0) as i32 * 120;
            let (flag, data) = match action.direction.as_deref() {
                Some("up") => (MOUSEEVENTF_WHEEL, amount),
                Some("left") => (MOUSEEVENTF_HWHEEL, -amount),
                Some("right") => (MOUSEEVENTF_HWHEEL, amount),
                _ => (MOUSEEVENTF_WHEEL, -amount),
            };
            send(&[mouse(flag, data)])
        }
        Kind::Type => type_text(action.text.as_deref().unwrap_or_default(), cancelled),
        Kind::Key => press_keys(&[action.key.unwrap_or_default()], cancelled),
        Kind::Hotkey => press_keys(
            &action
                .keys
                .unwrap_or_else(|| action.key.into_iter().collect()),
            cancelled,
        ),
        Kind::Wait => pause(
            action.amount.unwrap_or(500.0).round().clamp(50.0, 10_000.0) as u64,
            cancelled,
        ),
    }
}
