mod desktop;
mod input;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Rect {
    #[serde(default)]
    left: i32,
    #[serde(default)]
    top: i32,
    width: i32,
    height: i32,
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Command {
    Cancel,
    Screen,
    Windows,
    Window {
        target: String,
        focus: bool,
    },
    Elements {
        target: String,
    },
    Capture {
        region: Option<Rect>,
        #[serde(rename = "maxWidth")]
        max_width: u16,
        quality: u8,
    },
    Execute {
        action: Box<input::Action>,
        screen: Option<Rect>,
        speed: input::Speed,
    },
}

fn dispatch(
    command: Command,
    cancelled: &AtomicBool,
    automation: &mut Option<desktop::Automation>,
) -> Result<Value> {
    if cancelled.load(Ordering::Acquire) {
        return Err("Действие отменено.".into());
    }
    match command {
        Command::Screen => Ok(json!(desktop::screen()?)),
        Command::Windows => desktop::windows(),
        Command::Window { target, focus } => desktop::window(&target, focus),
        Command::Elements { target } => {
            if automation.is_none() {
                *automation = Some(desktop::Automation::new()?);
            }
            automation.as_ref().unwrap().elements(&target)
        }
        Command::Capture {
            region,
            max_width,
            quality,
        } => desktop::capture(region, max_width, quality),
        Command::Execute {
            action,
            screen,
            speed,
        } => {
            input::execute(*action, screen, speed, cancelled)?;
            Ok(Value::Null)
        }
        Command::Cancel => Ok(Value::Null),
    }
}

fn main() -> Result<()> {
    desktop::configure_dpi();
    let active = Arc::new(Mutex::new(None::<(u64, Arc<AtomicBool>)>));
    let input_active = Arc::clone(&active);
    let (send, receive) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        for line in io::stdin()
            .lock()
            .lines()
            .map_while(std::result::Result::ok)
        {
            let request = match serde_json::from_str::<Request>(&line) {
                Ok(request) => request,
                Err(error) => {
                    if let Ok(value) = serde_json::from_str::<Value>(&line)
                        && let Some(id) = value.get("id").and_then(Value::as_u64)
                    {
                        if send.send((id, Err(error.to_string()))).is_err() {
                            break;
                        }
                        continue;
                    }
                    break;
                }
            };
            if matches!(request.command, Command::Cancel) {
                if let Some((id, flag)) = &*input_active.lock().unwrap()
                    && *id == request.id
                {
                    flag.store(true, Ordering::Release);
                }
                continue;
            }
            let flag = Arc::new(AtomicBool::new(false));
            *input_active.lock().unwrap() = Some((request.id, Arc::clone(&flag)));
            if send
                .send((request.id, Ok((request.command, flag))))
                .is_err()
            {
                break;
            }
        }
        if let Some((_, flag)) = &*input_active.lock().unwrap() {
            flag.store(true, Ordering::Release);
        }
    });

    let mut output = io::BufWriter::new(io::stdout().lock());
    let mut automation = None;
    for (id, command) in receive {
        let result = match command {
            Ok((command, flag)) => {
                dispatch(command, &flag, &mut automation).map_err(|error| error.to_string())
            }
            Err(error) => Err(error),
        };
        let response = match result {
            Ok(value) => json!({ "id": id, "value": value }),
            Err(error) => json!({ "id": id, "error": error }),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
