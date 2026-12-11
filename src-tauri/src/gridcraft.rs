use crate::workbook_store::WorkbookStore;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};
use tokio::{process::Command, time::timeout};

#[derive(Deserialize, Serialize)]
struct Step {
    command: String,
    #[serde(default)]
    params: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WorkbookSource {
    Inline(String),
    Stored {
        #[serde(rename = "workbookRef")]
        key: String,
    },
}

#[derive(Deserialize)]
pub struct GridCraftRequest {
    workbook: Option<WorkbookSource>,
    #[serde(default)]
    sources: BTreeMap<String, WorkbookSource>,
    steps: Vec<Step>,
    #[serde(default)]
    save: bool,
    #[serde(default)]
    pdfs: Vec<String>,
}

#[derive(Serialize)]
pub struct GridCraftResult {
    results: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workbook: Option<String>,
    pdfs: BTreeMap<String, String>,
}

fn executable(app: &AppHandle) -> Result<PathBuf, String> {
    const FILE_NAME: &str = if cfg!(windows) {
        "gridcraft-cli.exe"
    } else {
        "gridcraft-cli"
    };
    #[cfg(debug_assertions)]
    {
        let development = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../vendor/gridcraft")
            .join(FILE_NAME);
        if development.is_file() {
            return Ok(development);
        }
    }
    let installed = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?
        .join("gridcraft")
        .join(FILE_NAME);
    if installed.is_file() {
        return Ok(installed);
    }
    Err("GridCraft is missing from this desktop build. Run npm run prepare:gridcraft when building E-Estimate.".into())
}

fn write_workbook(
    store: &WorkbookStore,
    path: &Path,
    workbook: &WorkbookSource,
) -> Result<(), String> {
    let bytes = match workbook {
        WorkbookSource::Inline(data) => STANDARD
            .decode(data)
            .map_err(|_| "Invalid GridCraft workbook bytes.")?,
        WorkbookSource::Stored { key } => store.bytes(key).map_err(|e| e.to_string())?,
    };
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err("GridCraft expects an XLSX workbook.".into());
    }
    fs::write(path, bytes).map_err(|error| error.to_string())
}

fn map_step(
    mut step: Step,
    sources: &BTreeMap<String, PathBuf>,
    pdfs: &BTreeMap<String, PathBuf>,
) -> Result<Step, String> {
    let path_mapping = match step.command.as_str() {
        "file.open" => Some(("$source:", sources)),
        "file.exportPdf" => Some(("$pdf:", pdfs)),
        "file.printPreview"
        | "file.close"
        | "file.saveBytes"
        | "document.inspect"
        | "sheet.read"
        | "sheet.activate"
        | "sheet.rename"
        | "table.rename"
        | "sheet.info"
        | "cell.get"
        | "cell.set"
        | "cell.setMany"
        | "book.inspect"
        | "pageLayout.pageSetup"
        | "formulas.defineName"
        | "formulas.deleteName"
        | "formulas.nameManager"
        | "edit.copy"
        | "edit.paste"
        | "edit.goTo"
        | "window.activate"
        | "view.pageLayout"
        | "view.normal"
        | "insert.link" => None,
        // Home commands in this API edit workbook content or its formatting.
        command if command.starts_with("home.") => None,
        command => {
            return Err(format!(
                "GridCraft command is unavailable for estimate output: {command}"
            ))
        }
    };
    if let Some((prefix, files)) = path_mapping {
        let path = step
            .params
            .get("path")
            .and_then(Value::as_str)
            .and_then(|value| value.strip_prefix(prefix))
            .and_then(|name| files.get(name))
            .ok_or_else(|| format!("{} must refer to a staged GridCraft file.", step.command))?;
        if step.command == "file.open" {
            step.params.clear();
        }
        step.params.insert(
            "path".into(),
            Value::String(path.to_string_lossy().into_owned()),
        );
    }
    Ok(step)
}

async fn run(
    store: &WorkbookStore,
    exe: &Path,
    req: GridCraftRequest,
) -> Result<GridCraftResult, String> {
    let temp = tempfile::Builder::new()
        .prefix("e-estimate-gridcraft-")
        .tempdir()
        .map_err(|error| error.to_string())?;
    let work_dir = temp.path();

    let mut sources = BTreeMap::new();
    for (index, (name, data)) in req.sources.iter().enumerate() {
        let path = work_dir.join(format!("source-{index}.xlsx"));
        write_workbook(store, &path, data)?;
        sources.insert(name.clone(), path);
    }
    let pdfs: BTreeMap<_, _> = req
        .pdfs
        .iter()
        .enumerate()
        .map(|(index, name)| (name.clone(), work_dir.join(format!("print-{index}.pdf"))))
        .collect();
    let mut script = String::new();
    for step in req.steps {
        let step = map_step(step, &sources, &pdfs)?;
        let line = serde_json::to_string(&step).map_err(|error| error.to_string())?;
        writeln!(&mut script, "{line}").expect("writing to a String cannot fail");
    }
    let script_path = work_dir.join("commands.jsonl");
    fs::write(&script_path, script).map_err(|error| error.to_string())?;

    let mut command = Command::new(exe);
    command
        .arg("run")
        .arg("--script")
        .arg(script_path)
        .current_dir(work_dir)
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    if let Some(workbook) = req.workbook {
        let input = work_dir.join("input.xlsx");
        write_workbook(store, &input, &workbook)?;
        command.arg("--in").arg(input);
    }
    let output_path = work_dir.join("output.xlsx");
    if req.save {
        command.arg("--out").arg(&output_path);
    }
    let output = timeout(Duration::from_secs(180), command.output())
        .await
        .map_err(|_| "GridCraft took too long to prepare the estimate.")?
        .map_err(|error| format!("Could not start GridCraft: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let message = stderr.trim().replace(
            &work_dir.to_string_lossy().into_owned(),
            "GridCraft working files",
        );
        return Err(format!(
            "GridCraft could not complete the export. {message}"
        ));
    }
    let results = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            serde_json::from_str(line)
                .map_err(|error| format!("Invalid GridCraft response: {error}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let read_result = |path: &Path| {
        fs::read(path)
            .map(|bytes| STANDARD.encode(bytes))
            .map_err(|error| {
                format!(
                    "GridCraft did not produce {}: {error}",
                    path.file_name().unwrap_or_default().to_string_lossy()
                )
            })
    };
    let workbook = req.save.then(|| read_result(&output_path)).transpose()?;
    let pdfs = pdfs
        .into_iter()
        .map(|(name, path)| Ok((name, read_result(&path)?)))
        .collect::<Result<BTreeMap<_, _>, String>>()?;
    Ok(GridCraftResult {
        results,
        workbook,
        pdfs,
    })
}

#[tauri::command]
pub async fn gridcraft_run(
    app: AppHandle,
    request: GridCraftRequest,
) -> Result<GridCraftResult, String> {
    run(&app.state::<WorkbookStore>(), &executable(&app)?, request).await
}
