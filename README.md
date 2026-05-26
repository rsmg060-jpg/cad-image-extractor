# cad-image-extractor

Standalone GPL-licensed CAD image extractor for DWG/DXF files.

This tool extracts raster images from CAD `OLE2FRAME` / `OLEFRAME` pasted-image objects and `IMAGEDEF` external image references. It is designed to be installed separately and called by other applications through a command-line interface.

This is an independent external tool. Applications that use it should call the user-installed executable through CLI arguments and read the generated image files / manifest output.

## Features

- Extracts pasted raster images from `OLE2FRAME` / `OLEFRAME` objects.
- Detects `IMAGEDEF` external image references and copies existing local raster files.
- Writes a machine-readable `manifest.json`.
- Writes troubleshooting reports: `dwg-objects-report.json` and `failures.json`.
- Uses `--valid-only` to avoid writing files that only look like images by extension but cannot be decoded by header and dimensions.
- Keeps the best raster candidate for each OLE object by default, reducing duplicate preview/mask images from the same pasted object.

## License

This tool depends on `@mlightcad/libredwg-web`, which is licensed under GPL-3.0. Therefore this project is licensed as `GPL-3.0-only`.

See:

- `LICENSE`
- `THIRD_PARTY_NOTICES.md`

## CLI

```powershell
cad-image-extractor --version
cad-image-extractor extract --input "E:\path\file.dwg" --out "D:\out" --manifest "D:\out\manifest.json" --valid-only
```

Output files:

- `manifest.json`: machine-readable output list. Consumers should read `outputs[].path`.
- `dwg-objects-report.json`: object statistics and diagnostic details.
- `failures.json`: objects that could not be decoded directly.
- `extracted\*.png|jpg|bmp|gif|webp`: validated raster images.

## Quick Start

Download `cad-image-extractor-win-x64.zip` from Releases and extract it.

Open PowerShell in the extracted folder and run:

```powershell
.\cad-image-extractor.exe --version
```

Extract images from a DWG file:

```powershell
.\cad-image-extractor.exe extract `
  --input "E:\path\file.dwg" `
  --out "$env:TEMP\cad-extract-output" `
  --manifest "$env:TEMP\cad-extract-output\manifest.json" `
  --valid-only
```

Extracted images will be written to:

```text
%TEMP%\cad-extract-output\extracted\
```

## Windows x64 Release Package

For normal users, download:

```text
cad-image-extractor-win-x64.zip
```

Extract the zip to a local folder. Recommended per-user install path:

```text
%LOCALAPPDATA%\CAD-Image-Extractor\
```

After extraction, keep this folder structure intact:

```text
cad-image-extractor.exe
runtime\node.exe
app\...
```

Do not move `cad-image-extractor.exe` out of the folder by itself. It needs the adjacent `runtime` and `app` folders.

Verify the installation:

```powershell
.\cad-image-extractor.exe --version
```

## Build From Source

Requirements:

- Windows x64
- Node.js 20+
- npm
- Rust toolchain with `rustc`

Install dependencies and run tests:

```powershell
npm install
npm test
```

Build the Windows runtime package:

```powershell
npm run package:win
```

The package will be generated in:

```text
dist\
  cad-image-extractor.exe
  runtime\node.exe
  app\...
```

`cad-image-extractor.exe` is a small launcher. It starts `runtime\node.exe` with `app\bin\cad-image-extractor.js`. This packaging style is used because `libredwg-web` needs a normal Node.js runtime for its WASM glue code.

## Notes

- DWG parsing is provided by `@mlightcad/libredwg-web`.
- OLE Compound stream parsing is provided by `cfb`.
- EMF/WMF and other non-raster formats may be reported as suspicious formats but are not emitted as normal extracted images.
- Some CAD files contain OLE objects that do not include directly decodable raster bytes. Those objects are recorded in `failures.json` and may require a render-and-crop fallback in a separate workflow.
