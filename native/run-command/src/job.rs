use crate::Result;
use std::ffi::OsStr;
use std::fs::File;
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::SECURITY_ATTRIBUTES,
    System::{
        JobObjects::*, Pipes::CreatePipe, SystemInformation::GetSystemDirectoryW, Threading::*,
    },
};
use windows::core::{PCWSTR, PWSTR};

fn wide(text: &OsStr) -> Result<Vec<u16>> {
    let mut units: Vec<_> = text.encode_wide().collect();
    if units.contains(&0) {
        return Err("команда или путь содержит нулевой символ".into());
    }
    units.push(0);
    Ok(units)
}

fn raw(handle: &OwnedHandle) -> HANDLE {
    HANDLE(handle.as_raw_handle())
}

fn pipe() -> Result<(OwnedHandle, OwnedHandle)> {
    let mut read = HANDLE::default();
    let mut write = HANDLE::default();
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        bInheritHandle: true.into(),
        ..Default::default()
    };
    unsafe {
        CreatePipe(&mut read, &mut write, Some(&attributes), 0)?;
        Ok((
            OwnedHandle::from_raw_handle(read.0),
            OwnedHandle::from_raw_handle(write.0),
        ))
    }
}

struct Attributes {
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
    _memory: Vec<usize>,
}

impl Attributes {
    fn new() -> Result<Self> {
        let mut length = 0;
        // The first call supplies the length needed for two attributes.
        let _ = unsafe { InitializeProcThreadAttributeList(None, 2, None, &mut length) };
        let mut memory = vec![0usize; length.div_ceil(size_of::<usize>())];
        let list = LPPROC_THREAD_ATTRIBUTE_LIST(memory.as_mut_ptr().cast());
        unsafe { InitializeProcThreadAttributeList(Some(list), 2, None, &mut length)? };
        Ok(Self {
            list,
            _memory: memory,
        })
    }

    // Both arrays are owned by the caller and stay alive through DeleteProcThreadAttributeList.
    unsafe fn handles(&mut self, attribute: u32, handles: &[HANDLE]) -> Result<()> {
        unsafe {
            UpdateProcThreadAttribute(
                self.list,
                0,
                attribute as usize,
                Some(handles.as_ptr().cast()),
                size_of_val(handles),
                None,
                None,
            )?;
        }
        Ok(())
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.list) };
    }
}

pub struct Job {
    group: OwnedHandle,
    process: OwnedHandle,
}

impl Job {
    pub fn spawn(command: &str, cwd: &str) -> Result<(Self, File, File)> {
        let mut system_directory = [0u16; 32_768];
        let length = unsafe { GetSystemDirectoryW(Some(&mut system_directory)) } as usize;
        if length == 0 || length >= system_directory.len() {
            return Err("не найден системный каталог Windows".into());
        }
        let system_directory = String::from_utf16(&system_directory[..length])?;
        let cmd = std::env::var_os("ComSpec")
            .unwrap_or_else(|| format!("{system_directory}\\cmd.exe").into());
        // Use the system chcp program by absolute path and an isolated, hidden console. Changing
        // its active code page must not change the user's console or a parallel command's output.
        let command = format!(
            "\"{}\" /d /s /c \"\"{system_directory}\\chcp.com\" 65001 >nul & {command}\"",
            cmd.to_string_lossy()
        );
        let mut command = wide(OsStr::new(&command))?;
        let executable = wide(&cmd)?;
        let cwd = wide(OsStr::new(cwd))?;

        let group =
            unsafe { OwnedHandle::from_raw_handle(CreateJobObjectW(None, PCWSTR::null())?.0) };
        let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                ..Default::default()
            },
            ..Default::default()
        };
        unsafe {
            SetInformationJobObject(
                raw(&group),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )?;
        }

        let (stdin, stdin_write) = pipe()?;
        drop(stdin_write);
        let (stdout, stdout_write) = pipe()?;
        let (stderr, stderr_write) = pipe()?;
        let std_handles = [raw(&stdin), raw(&stdout_write), raw(&stderr_write)];
        let jobs = [raw(&group)];
        let mut attributes = Attributes::new()?;
        unsafe {
            attributes.handles(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &std_handles)?;
            // Assign the job atomically at process creation, including if this worker crashes
            // during CreateProcessW. The command never gets an opportunity to launch outside it.
            attributes.handles(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
        }
        let startup = STARTUPINFOEXW {
            StartupInfo: STARTUPINFOW {
                cb: size_of::<STARTUPINFOEXW>() as u32,
                dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
                wShowWindow: 0, // SW_HIDE
                hStdInput: std_handles[0],
                hStdOutput: std_handles[1],
                hStdError: std_handles[2],
                ..Default::default()
            },
            lpAttributeList: attributes.list,
        };
        let mut info = PROCESS_INFORMATION::default();
        let process = unsafe {
            CreateProcessW(
                PCWSTR(executable.as_ptr()),
                Some(PWSTR(command.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_NEW_CONSOLE | EXTENDED_STARTUPINFO_PRESENT,
                None,
                PCWSTR(cwd.as_ptr()),
                &startup.StartupInfo,
                &mut info,
            )?;
            drop(OwnedHandle::from_raw_handle(info.hThread.0));
            OwnedHandle::from_raw_handle(info.hProcess.0)
        };
        Ok((
            Self { group, process },
            File::from(stdout),
            File::from(stderr),
        ))
    }

    pub fn exit_code(&self) -> Result<Option<u32>> {
        match unsafe { WaitForSingleObject(raw(&self.process), 0) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                unsafe { GetExitCodeProcess(raw(&self.process), &mut code)? };
                Ok(Some(code))
            }
            WAIT_TIMEOUT => Ok(None),
            _ => Err(windows::core::Error::from_thread().into()),
        }
    }

    pub fn active_processes(&self) -> Result<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        unsafe {
            QueryInformationJobObject(
                Some(raw(&self.group)),
                JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of_val(&info) as u32,
                None,
            )?;
        }
        Ok(info.ActiveProcesses)
    }

    pub fn finish(&self) -> Result<()> {
        if self.active_processes()? > 0 {
            unsafe { TerminateJobObject(raw(&self.group), 1)? };
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.active_processes()? > 0 {
            if Instant::now() >= deadline {
                return Err("Windows не подтвердила завершение дерева процессов".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }
}
