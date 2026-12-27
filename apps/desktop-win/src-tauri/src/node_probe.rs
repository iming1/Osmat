// Author: Tanner
// Osmat Desktop — Bounded FloorJobCage Node Probes (`node -v`, `where.exe node`) & Per-Path Cache

use osmat_win_driver::FloorJobCage;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const NODE_PROBE_TIMEOUT: Duration = Duration::from_millis(2_500);
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(15);
const MAX_PROBE_STDOUT_BYTES: usize = 64 * 1024;

struct ProbeExecution {
    stdout: Option<String>,
    #[cfg(test)]
    tracked_pids: Vec<u32>,
}

fn read_bounded_and_drain<R: Read>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(buf.len());
                if remaining > 0 {
                    buf.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    buf
}

fn terminate_probe_tree(cage: &FloorJobCage, child: &mut Child) {
    let _ = cage.terminate(1);
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
fn collect_cage_pids(cage: &FloorJobCage, child_pid: u32) -> Vec<u32> {
    let mut pids = cage.active_pids();
    if child_pid != 0 && !pids.contains(&child_pid) {
        pids.push(child_pid);
    }
    pids
}

fn run_bounded_probe_internal(
    cmd: &mut Command,
    timeout: Duration,
    stop_flag: Option<&AtomicBool>,
) -> ProbeExecution {
    if stop_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
        return ProbeExecution {
            stdout: None,
            #[cfg(test)]
            tracked_pids: Vec::new(),
        };
    }

    let Ok(cage) = FloorJobCage::new() else {
        return ProbeExecution {
            stdout: None,
            #[cfg(test)]
            tracked_pids: Vec::new(),
        };
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = cage.spawn_command(cmd) else {
        return ProbeExecution {
            stdout: None,
            #[cfg(test)]
            tracked_pids: Vec::new(),
        };
    };

    #[cfg(test)]
    let child_pid = child.id();

    let stdout_pipe = child.stdout.take();
    let reader_handle = thread::spawn(move || {
        stdout_pipe
            .map(|pipe| read_bounded_and_drain(pipe, MAX_PROBE_STDOUT_BYTES))
            .unwrap_or_default()
    });

    let deadline = Instant::now() + timeout;
    loop {
        if stop_flag.is_some_and(|f| f.load(Ordering::SeqCst)) {
            #[cfg(test)]
            let tracked_pids = collect_cage_pids(&cage, child_pid);
            terminate_probe_tree(&cage, &mut child);
            drop(cage);
            return ProbeExecution {
                stdout: None,
                #[cfg(test)]
                tracked_pids,
            };
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                #[cfg(test)]
                let tracked_pids = collect_cage_pids(&cage, child_pid);
                let _ = cage.terminate(1);
                drop(cage);
                let stdout = if status.success() {
                    reader_handle
                        .join()
                        .ok()
                        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                } else {
                    None
                };
                return ProbeExecution {
                    stdout,
                    #[cfg(test)]
                    tracked_pids,
                };
            }
            Ok(None) => {}
            Err(_) => {
                #[cfg(test)]
                let tracked_pids = collect_cage_pids(&cage, child_pid);
                terminate_probe_tree(&cage, &mut child);
                drop(cage);
                return ProbeExecution {
                    stdout: None,
                    #[cfg(test)]
                    tracked_pids,
                };
            }
        }

        if Instant::now() >= deadline {
            #[cfg(test)]
            let tracked_pids = collect_cage_pids(&cage, child_pid);
            terminate_probe_tree(&cage, &mut child);
            drop(cage);
            return ProbeExecution {
                stdout: None,
                #[cfg(test)]
                tracked_pids,
            };
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(remaining.min(PROBE_POLL_INTERVAL));
    }
}

pub(crate) fn run_bounded_probe_stdout(
    cmd: &mut Command,
    timeout: Duration,
    stop_flag: Option<&AtomicBool>,
) -> Option<String> {
    run_bounded_probe_internal(cmd, timeout, stop_flag).stdout
}

pub(crate) fn parse_node_version_supports_use_env_proxy(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    major >= 24 || (major == 22 && minor >= 16)
}

fn env_proxy_cache() -> &'static Mutex<HashMap<PathBuf, bool>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn node_supports_use_env_proxy_cached_with(
    cache: &Mutex<HashMap<PathBuf, bool>>,
    node_bin: &Path,
    timeout: Duration,
    stop_flag: Option<&AtomicBool>,
) -> bool {
    if let Some(&cached) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(node_bin)
    {
        return cached;
    }

    let mut cmd = Command::new(node_bin);
    cmd.arg("-v");
    let Some(stdout) = run_bounded_probe_stdout(&mut cmd, timeout, stop_flag) else {
        return false;
    };

    let supported = parse_node_version_supports_use_env_proxy(&stdout);
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(node_bin.to_path_buf(), supported);
    supported
}

pub(crate) fn node_supports_use_env_proxy(node_bin: &Path, stop_flag: Option<&AtomicBool>) -> bool {
    node_supports_use_env_proxy_cached_with(
        env_proxy_cache(),
        node_bin,
        NODE_PROBE_TIMEOUT,
        stop_flag,
    )
}

pub(crate) fn probe_where_node(stop_flag: Option<&AtomicBool>) -> Option<PathBuf> {
    let mut cmd = Command::new("where.exe");
    cmd.arg("node");
    let stdout = run_bounded_probe_stdout(&mut cmd, NODE_PROBE_TIMEOUT, stop_flag)?;
    let first = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    let path = PathBuf::from(first);
    path.is_file().then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use osmat_win_driver::is_pid_running;
    use std::env;
    use std::fs;
    use std::io::Write;
    use std::sync::atomic::AtomicU64;
    use std::sync::Arc;

    static PROBE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn make_temp_probe_dir(label: &str) -> PathBuf {
        let seq = PROBE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir().join(format!(
            "osmat-node-probe-test-{}-{}-{}",
            std::process::id(),
            seq,
            label
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp probe dir");
        dir
    }

    fn write_cmd_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, body.replace('\n', "\r\n")).expect("write test cmd script");
        path
    }

    fn wait_for_pids_reaped(pids: &[u32]) {
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            if pids.iter().all(|&pid| !is_pid_running(pid)) {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        for &pid in pids {
            assert!(
                !is_pid_running(pid),
                "probe process PID {pid} must be reaped after FloorJobCage termination"
            );
        }
    }

    #[test]
    fn bounded_probe_times_out_and_reaps_process_tree() {
        let dir = make_temp_probe_dir("timeout");
        let script = write_cmd_script(
            &dir,
            "stalled-node.cmd",
            "@echo off\nping.exe -n 30 127.0.0.1 >nul\n",
        );

        let started = Instant::now();
        let mut cmd = Command::new(&script);
        let outcome = run_bounded_probe_internal(&mut cmd, Duration::from_millis(450), None);
        let elapsed = started.elapsed();

        assert!(outcome.stdout.is_none(), "stalled probe must time out");
        assert!(
            elapsed < Duration::from_secs(3),
            "bounded timeout must return promptly, took {elapsed:?}"
        );
        assert!(
            !outcome.tracked_pids.is_empty(),
            "expected at least one tracked PID inside FloorJobCage"
        );
        wait_for_pids_reaped(&outcome.tracked_pids);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_probe_aborts_early_when_stop_flag_is_set() {
        let dir = make_temp_probe_dir("stop-flag");
        let script = write_cmd_script(
            &dir,
            "stalled-stop.cmd",
            "@echo off\nping.exe -n 30 127.0.0.1 >nul\n",
        );
        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_trigger = Arc::clone(&stop_flag);
        let trigger = thread::spawn(move || {
            thread::sleep(Duration::from_millis(120));
            stop_trigger.store(true, Ordering::SeqCst);
        });

        let started = Instant::now();
        let mut cmd = Command::new(&script);
        let outcome =
            run_bounded_probe_internal(&mut cmd, Duration::from_secs(5), Some(&stop_flag));
        let elapsed = started.elapsed();
        let _ = trigger.join();

        assert!(outcome.stdout.is_none(), "aborted probe must return None");
        assert!(
            elapsed < Duration::from_secs(2),
            "stop flag must abort probe well before 5s timeout, took {elapsed:?}"
        );
        wait_for_pids_reaped(&outcome.tracked_pids);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_bounded_and_drain_prevents_pipe_deadlock_above_limit() {
        let (reader, mut writer) = io::pipe().expect("io::pipe");
        let writer_thread = thread::spawn(move || {
            let chunk = vec![b'a'; 16 * 1024];
            for _ in 0..8 {
                writer.write_all(&chunk).expect("pipe write must not EPIPE");
            }
        });
        let captured = read_bounded_and_drain(reader, MAX_PROBE_STDOUT_BYTES);
        writer_thread.join().expect("writer thread join");
        assert_eq!(captured.len(), MAX_PROBE_STDOUT_BYTES);
    }

    #[test]
    fn node_supports_use_env_proxy_caches_per_path_and_falls_back_false_on_timeout() {
        let dir = make_temp_probe_dir("cache");
        let cache: Mutex<HashMap<PathBuf, bool>> = Mutex::new(HashMap::new());

        let v24_bin = write_cmd_script(&dir, "node-v24.cmd", "@echo off\necho v24.14.1\n");
        assert!(node_supports_use_env_proxy_cached_with(
            &cache,
            &v24_bin,
            NODE_PROBE_TIMEOUT,
            None
        ));
        // Overwrite with a hanging shim; cached entry must satisfy the second call immediately.
        write_cmd_script(
            &dir,
            "node-v24.cmd",
            "@echo off\nping.exe -n 30 127.0.0.1 >nul\n",
        );
        let cached_started = Instant::now();
        assert!(node_supports_use_env_proxy_cached_with(
            &cache,
            &v24_bin,
            Duration::from_millis(200),
            None
        ));
        assert!(
            cached_started.elapsed() < Duration::from_millis(100),
            "cached binary path must not re-run node -v"
        );

        let v20_bin = write_cmd_script(&dir, "node-v20.cmd", "@echo off\necho v20.18.1\n");
        assert!(!node_supports_use_env_proxy_cached_with(
            &cache,
            &v20_bin,
            NODE_PROBE_TIMEOUT,
            None
        ));
        assert_eq!(
            cache.lock().unwrap().get(&v20_bin).copied(),
            Some(false),
            "successful false version probe should be cached per path"
        );

        let stalled_bin = write_cmd_script(
            &dir,
            "node-hang.cmd",
            "@echo off\nping.exe -n 30 127.0.0.1 >nul\n",
        );
        assert!(!node_supports_use_env_proxy_cached_with(
            &cache,
            &stalled_bin,
            Duration::from_millis(250),
            None
        ));
        assert!(
            !cache.lock().unwrap().contains_key(&stalled_bin),
            "timed-out probe must fall back to false without poisoning cache"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
