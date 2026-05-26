use std::env;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{exit, Command};

fn main() {
    let exe_path = match env::current_exe() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("cad-image-extractor launcher: cannot resolve current exe: {error}");
            exit(1);
        }
    };
    let exe_dir = match exe_path.parent() {
        Some(dir) => dir.to_path_buf(),
        None => {
            eprintln!("cad-image-extractor launcher: cannot resolve exe directory");
            exit(1);
        }
    };

    let node_path: PathBuf = exe_dir.join("runtime").join("node.exe");
    let script_path: PathBuf = exe_dir
        .join("app")
        .join("bin")
        .join("cad-image-extractor.js");

    if !node_path.is_file() {
        eprintln!(
            "cad-image-extractor launcher: missing runtime node.exe: {}",
            node_path.display()
        );
        exit(1);
    }
    if !script_path.is_file() {
        eprintln!(
            "cad-image-extractor launcher: missing app entry: {}",
            script_path.display()
        );
        exit(1);
    }

    let args: Vec<OsString> = env::args_os().skip(1).collect();
    let status = match Command::new(&node_path).arg(&script_path).args(args).status() {
        Ok(status) => status,
        Err(error) => {
            eprintln!("cad-image-extractor launcher: failed to start node.exe: {error}");
            exit(1);
        }
    };

    exit(status.code().unwrap_or(1));
}
