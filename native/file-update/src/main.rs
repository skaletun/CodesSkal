#![windows_subsystem = "windows"]

use serde::Deserialize;
use std::collections::HashSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject};

const STAGE: &str = ".codeskal-file-update";

#[derive(Deserialize)]
struct Plan {
    operations: Vec<Operation>,
}

#[derive(Deserialize)]
struct Operation {
    path: String,
    existed: bool,
    remove: bool,
}

struct Parent(HANDLE);

impl Drop for Parent {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn bad(message: impl Into<String>) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, message.into())
}

fn metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.file_attributes() & 0x400 != 0 => {
            Err(bad(format!("Reparse point: {}", path.display())))
        }
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn relative_path(value: &str) -> io::Result<PathBuf> {
    let mut result = PathBuf::new();
    for (index, part) in value.split('/').enumerate() {
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let device = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
            || ["com", "lpt"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|tail| {
                    tail.chars().count() == 1
                        && tail
                            .chars()
                            .any(|c| c.is_ascii_digit() || "¹²³".contains(c))
                })
            });
        let component = Path::new(part).components().collect::<Vec<_>>();
        if part.is_empty()
            || part.ends_with(['.', ' '])
            || device
            || part.chars().any(|c| c < ' ' || "<>:\"\\|?*".contains(c))
            || !matches!(component.as_slice(), [Component::Normal(_)])
            || index == 0
                && (part.eq_ignore_ascii_case(STAGE)
                    || part.eq_ignore_ascii_case("Uninstall CodesSkal.exe"))
        {
            return Err(bad("Unsafe file update path"));
        }
        result.push(part);
    }
    Ok(result)
}

fn destination(root: &Path, relative: &Path, create: bool) -> io::Result<PathBuf> {
    let mut parent = root.to_path_buf();
    for part in relative.parent().unwrap_or(Path::new("")).components() {
        parent.push(part);
        match metadata(&parent)? {
            Some(info) if info.is_dir() => (),
            Some(_) => return Err(bad("Update parent is not a directory")),
            None if create => fs::create_dir(&parent)?,
            None => (),
        }
    }
    let target = root.join(relative);
    if metadata(&target)?.is_some_and(|info| !info.is_file()) {
        return Err(bad("Update destination is not a regular file"));
    }
    Ok(target)
}

fn marker(stage: &Path, name: &str) -> io::Result<()> {
    let temporary = stage.join(format!("{name}.tmp"));
    File::create(&temporary)?.sync_all()?;
    fs::rename(temporary, stage.join(name))
}

fn replace(from: &Path, to: &Path) -> io::Result<()> {
    for attempt in 0..=20 {
        match fs::rename(from, to) {
            Err(error) if attempt < 20 && matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                thread::sleep(Duration::from_millis(100));
            }
            result => return result,
        }
    }
    unreachable!()
}

fn rollback(root: &Path, stage: &Path, plan: &[(Operation, PathBuf)]) -> io::Result<()> {
    let mut result = Ok(());
    for (index, (operation, relative)) in plan.iter().enumerate().rev() {
        let saved = stage.join("backups").join(index.to_string());
        let staged = stage.join("files").join(index.to_string());
        let undo = || -> io::Result<()> {
            if (operation.remove || !staged.exists())
                && metadata(&saved)?.is_some_and(|info| info.is_file())
            {
                replace(&saved, &destination(root, relative, true)?)?;
            } else if !operation.existed && !staged.exists() {
                let target = destination(root, relative, false)?;
                if metadata(&target)?.is_some() {
                    // Put it back in staging so repeating rollback remains safe.
                    replace(&target, &staged)?;
                }
            }
            Ok(())
        };
        if let Err(error) = undo() {
            result = Err(error);
        }
    }
    result
}

fn apply(root: &Path, stage: &Path, plan: &[(Operation, PathBuf)]) -> io::Result<()> {
    for (index, (operation, relative)) in plan.iter().enumerate() {
        let target = destination(root, relative, false)?;
        if metadata(&target)?.is_some() != operation.existed {
            return Err(bad("Installation changed after staging"));
        }
        if !operation.remove
            && !metadata(&stage.join("files").join(index.to_string()))?
                .is_some_and(|info| info.is_file())
        {
            return Err(bad("Missing staged update file"));
        }
    }
    marker(stage, "applying")?;
    for (index, (operation, relative)) in plan.iter().enumerate() {
        let target = destination(root, relative, !operation.remove)?;
        let backup = stage.join("backups").join(index.to_string());
        if operation.remove {
            replace(&target, &backup)?;
        } else {
            if operation.existed && fs::hard_link(&target, &backup).is_err() {
                let temporary = backup.with_extension("tmp");
                fs::copy(&target, &temporary)?;
                File::open(&temporary)?.sync_all()?;
                replace(&temporary, &backup)?;
            }
            replace(&stage.join("files").join(index.to_string()), &target)?;
        }
    }
    Ok(())
}

fn start_app(root: &Path) -> Command {
    let mut command = Command::new(root.join("CodesSkal.exe"));
    command
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

fn start_and_verify(root: &Path, stage: &Path) -> io::Result<()> {
    marker(stage, "launching")?;
    let mut app = start_app(root).arg("--codeskal-file-update").spawn()?;
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        if stage.join("healthy").is_file() {
            return Ok(());
        }
        if app.try_wait()?.is_some() {
            return Err(bad("Updated app exited before reporting readiness"));
        }
        thread::sleep(Duration::from_millis(50));
    }
    app.kill()?;
    app.wait()?;
    Err(io::Error::new(
        ErrorKind::TimedOut,
        "Updated app did not start",
    ))
}

fn run(stage: &Path) -> io::Result<()> {
    let root = stage
        .parent()
        .ok_or_else(|| bad("Missing installation root"))?;
    if stage.file_name().and_then(|name| name.to_str()) != Some(STAGE)
        || !metadata(stage)?.is_some_and(|info| info.is_dir())
        || !metadata(root)?.is_some_and(|info| info.is_dir())
    {
        return Err(bad("Invalid update directory"));
    }
    let lock = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .share_mode(0)
        .open(stage.join("lease"));
    let _lock = match lock {
        Ok(lock) => lock,
        Err(error) if error.raw_os_error() == Some(32) => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut args = std::env::args().skip(1);
    let mode = args.next().ok_or_else(|| bad("Missing update mode"))?;
    if !matches!(mode.as_str(), "apply" | "recover") {
        return Err(bad("Unknown update mode"));
    }
    let pid = args
        .next()
        .and_then(|arg| arg.parse::<u32>().ok())
        .ok_or_else(|| bad("Missing parent process ID"))?;
    let parent =
        Parent(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.map_err(io::Error::other)?);
    let plan: Plan = serde_json::from_slice(&fs::read(stage.join("plan.json"))?)?;
    if plan.operations.is_empty() || plan.operations.len() > 60_000 {
        return Err(bad("Invalid file update plan"));
    }
    for directory in ["files", "backups"] {
        if !metadata(&stage.join(directory))?.is_some_and(|info| info.is_dir()) {
            return Err(bad("Invalid journal directory"));
        }
    }
    let mut paths = HashSet::new();
    let operations = plan
        .operations
        .into_iter()
        .map(|operation| {
            if (operation.remove && !operation.existed)
                || !paths.insert(operation.path.to_lowercase())
            {
                return Err(bad("Invalid update operation"));
            }
            let relative = relative_path(&operation.path)?;
            Ok((operation, relative))
        })
        .collect::<io::Result<Vec<_>>>()?;
    if mode == "apply" {
        marker(stage, "handoff")?;
    }
    if unsafe { WaitForSingleObject(parent.0, 30_000) } != WAIT_OBJECT_0 {
        return Err(io::Error::new(
            ErrorKind::TimedOut,
            "Previous app did not exit",
        ));
    }
    if mode == "apply" {
        match apply(root, stage, &operations).and_then(|()| start_and_verify(root, stage)) {
            Ok(()) => return marker(stage, "done"),
            Err(error) => fs::write(stage.join("failed"), error.to_string())?,
        }
    } else if stage.join("healthy").is_file() {
        marker(stage, "done")?;
        return start_app(root).spawn().map(|_| ());
    } else {
        fs::write(stage.join("failed"), "The file update was interrupted")?;
    }
    if stage.join("applying").is_file() {
        rollback(root, stage, &operations)?;
    }
    marker(stage, "done")?;
    start_app(root).spawn().map(|_| ())
}

fn main() -> io::Result<()> {
    let exe = std::env::current_exe()?;
    let stage = exe
        .parent()
        .ok_or_else(|| bad("Missing update directory"))?;
    if let Err(error) = run(stage) {
        let _ = fs::write(stage.join("worker-error.txt"), error.to_string());
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_and_rollback_touch_only_planned_files() -> io::Result<()> {
        let root =
            std::env::temp_dir().join(format!("codeskal-file-update-test-{}", std::process::id()));
        fs::create_dir(&root)?;
        let stage = root.join(STAGE);
        fs::create_dir_all(stage.join("files"))?;
        fs::create_dir(stage.join("backups"))?;
        fs::write(root.join("old.txt"), "previous")?;
        fs::write(root.join("retired.txt"), "remove me")?;
        fs::write(root.join("untouched.txt"), "keep me")?;
        fs::write(stage.join("files/0"), "replacement")?;
        fs::write(stage.join("files/2"), "addition")?;
        let plan = [
            (
                Operation {
                    path: "old.txt".into(),
                    existed: true,
                    remove: false,
                },
                PathBuf::from("old.txt"),
            ),
            (
                Operation {
                    path: "retired.txt".into(),
                    existed: true,
                    remove: true,
                },
                PathBuf::from("retired.txt"),
            ),
            (
                Operation {
                    path: "new.txt".into(),
                    existed: false,
                    remove: false,
                },
                PathBuf::from("new.txt"),
            ),
        ];
        apply(&root, &stage, &plan)?;
        assert_eq!(fs::read_to_string(root.join("old.txt"))?, "replacement");
        assert!(!root.join("retired.txt").exists());
        assert_eq!(fs::read_to_string(root.join("new.txt"))?, "addition");
        rollback(&root, &stage, &plan)?;
        rollback(&root, &stage, &plan)?;
        assert_eq!(fs::read_to_string(root.join("old.txt"))?, "previous");
        assert_eq!(fs::read_to_string(root.join("retired.txt"))?, "remove me");
        assert!(!root.join("new.txt").exists());
        assert_eq!(fs::read_to_string(root.join("untouched.txt"))?, "keep me");
        fs::remove_dir_all(root)
    }

    #[test]
    fn rejects_paths_outside_the_managed_tree() {
        for invalid in [
            "../config.json",
            "x/..",
            "C:/foo",
            "x\\y",
            "x/NUL.txt",
            ".codeskal-file-update/plan.json",
            "Uninstall CodesSkal.exe",
        ] {
            assert!(relative_path(invalid).is_err(), "accepted {invalid}");
        }
        assert!(relative_path("resources/app/dist/server.js").is_ok());
    }
}
