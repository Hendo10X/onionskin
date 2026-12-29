# Onionskin

Keeps every save of your 3D models, and shows you what changed between any two.

![Two saves of a house compared, with additions in green, deletions in red and changes in amber](docs/compare.png)

## Download

Get the installer from the [latest release](https://github.com/Hendo10X/onionskin/releases/latest). It's free and runs on 64-bit Windows.

The app isn't signed yet, so Windows may say it's from an unknown publisher. Choose **More info**, then **Run anyway**.

## What it does

- **Records every save** in the folders you choose, while you work in your usual app.
- **Compares two saves** of a Rhino `.3dm` file in 3D, object by object.
- **Restores any save** as a new copy. It never replaces your current file.
- **Keeps a second copy** of the history on a USB drive or in a cloud folder.
- **Recovers on a new PC** from that second copy.

It also records `.skp`, `.rvt`, `.dwg`, `.blend`, `.ifc`, `.obj` and `.stl` files. You can restore those, but 3D preview and compare only work with `.3dm`.

## Your files stay yours

There's no account, and Onionskin doesn't upload anything. The history stays on your PC, plus the second copy if you turn it on. The second copy has no password, so keep the drive somewhere safe.

## Build it yourself

You need [Rust](https://rustup.rs), [Node.js](https://nodejs.org), [pnpm](https://pnpm.io) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```sh
pnpm install
pnpm exec tauri dev     # run it
pnpm exec tauri build   # make the installer
pnpm exec vitest run    # test the interface and compare
cargo test --release -p onionskin-store   # test the storage
```
