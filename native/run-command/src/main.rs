mod job;
mod output;

use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    command: String,
    cwd: String,
    timeout_ms: u64,
    max_output: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    exit_code: Option<u32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    aborted: bool,
    truncated: bool,
}

fn run(request: Request, stop: mpsc::Receiver<()>) -> Result<Response> {
    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms.clamp(1, 600_000));
    if stop.try_recv().is_ok() {
        return Ok(Response {
            aborted: true,
            ..Default::default()
        });
    }

    let (job, stdout, stderr) = job::Job::spawn(&request.command, &request.cwd)?;
    let limit = request.max_output.min(120_000);
    // Both pipes must be drained even when the displayed output has reached its limit.
    let stdout = std::thread::spawn(move || output::collect(stdout, limit));
    let stderr = std::thread::spawn(move || output::collect(stderr, limit));
    let mut response = Response::default();
    loop {
        // A successful shell can leave a build worker running. Keep the original deadline
        // until those descendants exit, even if they have already closed their output pipes.
        if let Some(code) = job.exit_code()?
            && (code != 0 || job.active_processes()? == 0)
        {
            response.exit_code = Some(code);
            break;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            response.timed_out = true;
            break;
        }
        match stop.recv_timeout(remaining.min(Duration::from_millis(15))) {
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            _ => {
                response.aborted = true;
                break;
            }
        }
    }
    // The shell can exit before a descendant. End the whole job before publishing a result.
    job.finish()?;
    drop(job);
    let stdout = stdout.join().map_err(|_| "stdout reader stopped")??;
    let stderr = stderr.join().map_err(|_| "stderr reader stopped")??;
    response.stdout = stdout.text;
    response.stderr = stderr.text;
    response.truncated = stdout.truncated || stderr.truncated;
    Ok(response)
}

fn main() -> Result<()> {
    let mut input = BufReader::new(io::stdin());
    let mut line = String::new();
    if input.read_line(&mut line)? == 0 {
        return Ok(());
    }
    let request = serde_json::from_str::<Request>(&line)?;
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        // A byte means cancel. EOF also stops the job if CodesSkal itself has crashed.
        let _ = input.read(&mut [0u8]);
        let _ = send.send(());
    });

    let response = run(request, receive).unwrap_or_else(|error| Response {
        stderr: format!("Не удалось выполнить команду: {error}"),
        ..Default::default()
    });
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &response)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}
