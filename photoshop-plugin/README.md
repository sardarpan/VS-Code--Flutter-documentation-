# Auto Sheet Maker v2.0 — Photoshop UXP source

This folder is the unpacked source for the supplied Photoshop plugin. It includes the original four source files plus generated icon and mask assets referenced by the manifest and panel.

## Install for local testing

1. Install Adobe's **UXP Developer Tool** and Photoshop 24.0 or later.
2. Open UXP Developer Tool and choose **Add Plugin** / **Add Plugin from disk**.
3. Select this folder (the one containing `manifest.json`).
4. Load the plugin, then open **Plugins → Auto Sheet Maker v2.0** in Photoshop.
5. Use the **Folder** control to select your own layout PSD folder. The plugin stores a UXP persistent folder token and attempts to restore it next time; it no longer tries to open a developer-specific `F:\...` path.

For a distributable `.ccx`, use UXP Developer Tool's package/signing workflow. This source folder is not itself a signed `.ccx` installer.

## Generated assets

The uploaded source referenced three manifest icons and twelve `masks/*.png` files, but those assets were not included with the source. `tools/generate_assets.py` creates valid transparent PNG replacements using Python's standard library:

```sh
python3 tools/generate_assets.py
```

The generated brush and torn-edge masks are functional starter assets, not the original artwork. Replace them with your own PNG artwork (keeping filenames) if you have the originals.

## Checks performed

- `node --check main.js`
- `manifest.json` parses as JSON.
- All icon and mask paths referenced in the manifest and panel exist.

Photoshop host operations still need a test inside Photoshop; `batchPlay`, modal history, file pickers, and layer transforms cannot be fully validated in a browser or Node-only environment.
