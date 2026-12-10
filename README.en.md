<div align="center">

# Red Choir

[中文](README.md) | **English**

[![Version](https://img.shields.io/badge/version-v1.1.3-982d3d?style=flat-square)](README.en.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-2b2420?style=flat-square)](LICENSE)
[![Notation](https://img.shields.io/badge/notation-Pure%20Jianpu%20%2B%20SATB%20Mixed-c0392b?style=flat-square)](#1-publication-grade-dual-view-engraving--export)
[![Privacy](https://img.shields.io/badge/audio-Local--First%20Pitch%20Engine-216e4e?style=flat-square)](#privacy--local-first-architecture)

**An all-in-one SATB choral engraving, dual-view notation, real-time pitch scoring, and choir rehearsal platform**

One unified score model drives **publication-grade Chinese Choral Jianpu** and **synchronized Staff + Jianpu mixed scores**—complete with **stacked divisi rendering**, **independent Voice 1 / Voice 2 pitch grading**, **multi-track SATB + Piano mixing**, and **vector PDF printing**.

</div>

<br/>

![Red Choir v1.1.3 Dual-View Engraving: Pure Choral Jianpu vs Mixed Staff + Jianpu](docs/images/hero-dual-engraving.png)

<sub>Rendered live by the Red Choir v1.1.3 engraving engine using a public-domain CC0 SATB arrangement of *Jasmine Flower*. Left: Pure Choral Jianpu with Chinese bass octave convention and pure-black stacked divisi. Right: Beat-synchronized Bravura staff + jianpu mixed score.</sub>

---

## Core Capabilities at a Glance

![Red Choir End-to-End Choral Rehearsal Suite](docs/images/workflow-overview.png)

---

## Feature Highlights

### 1. Publication-Grade Dual-View Engraving & Export

| Capability | Details |
| --- | --- |
| **Pure Choral Jianpu View** | Matches formal Chinese choral jianpu engraving: top-left key/time header, choral `[` bracket with `S. / A. / T. / B.` labels, boxed measure numbers, numeral-height barlines, uniform lyric baselines, and automatic piano hiding. |
| **Chinese Bass Octave Convention** | Single-staff F-clef vocal parts (Bass) automatically display using standard Chinese choral octave notation to avoid cluttered double under-dots, while playback synthesis and pitch grading keep true sounding MIDI pitches. |
| **Pure-Black Stacked Divisi** | Split voices (Voice 1 / Voice 2) render cleanly stacked in pure black on a single view with automatic tie/slur, beam, and dot clearance—zero page switching required. |
| **Mixed Staff + Jianpu Engraving** | Vector Bravura/SMuFL five-line staff vertically aligned beat-for-beat with jianpu numerals and lyrics, featuring true-ink bounding-box collision avoidance and clean pagination. |
| **Vector PDF & Part Audio Export** | Export print-ready **PDF / PNG** scores in either Pure Jianpu or Mixed view, plus offline-rendered per-part **MP3 + MIDI** piano practice tracks. |

---

### 2. Per-Part Practice & Real-Time Divisi Pitch Scoring

![Real-Time Choral Practice and Divisi Scoring Workbench](docs/images/practice-workbench.png)

- **Independent Divisi Voice Scoring**: Scores always display both Voice 1 and Voice 2 stacked together; in Practice mode, divisi parts unlock an explicit **Voice 1 / Voice 2** toggle so real-time pitch feedback, cents-level grading, bar accuracy, and guide vocals track your chosen voice (automatically falling back to Voice 1 on unison bars).
- **SATB + Piano Mixer**: Independent **Mute (M) / Solo (S) / Volume** faders for Soprano, Alto, Tenor, Bass, and Piano accompaniment, paired with starting pitch cue, count-in, tempo scaling, and semitone transposition.
- **Unified Performance Clock & Focused Drilling**: Playback, audio export, and pitch comparison share one repeat-expanded `TempoClock`, supporting measure bookmarks, **AB-looping**, **headphone latency calibration**, and one-tap drilling of weak measures.

---

### 3. Multi-Format Ingestion, Offline OMR & Visual Proofing

- **Broad Format Support**: Import **MusicXML**, 123 jianpu, ABC, JP-Word (`.jpwabc`), plain-text jianpu, Muse (`.jcx`), and project bundles (`.dolcechoir` / `.dolcepractice`).
- **Offline Sheet Music Recognition (OMR)**: Recognizes vector/scanned five-line PDFs and jianpu images with resumable multi-page ingestion.
- **Explicit SATB Part Mapping**: Automatically distinguishes SATB vocal lines from grand-staff piano accompaniment and explicitly flags tempo conflicts, unknown repeats, or ambiguous voices instead of silently guessing melodies.
- **Measure-Level Image Proofing**: Low-confidence measures are highlighted so editors can inspect the original scan side by side and fine-tune pitch, rhythm, or lyrics.

---

### 4. Choir Collaborative Workspace

- **Role-Based Rehearsal Management**: Supports **Conductor / Leader**, **Section Leader**, and **Choir Member** roles organized by vocal section.
- **Auto-Syncing Choir Score Library**: Publish, pin, and distribute scores across the choir; whenever a score revision is published, outdated local caches are automatically flagged and refreshed so everyone rehearses from the latest edition.
- **Rehearsal Workflow Tools**: Includes rehearsal check-in, vocal-part homework submissions, and section progress tracking.

---

## Privacy & Local-First Architecture

- **100% Local Real-Time Pitch Analysis**: Fundamental frequency tracking (MPM algorithm) and intonation scoring run entirely on-device—live microphone singing audio is never uploaded during practice.
- **Rights-Aware Distribution**: Distinguishes private local scores, authorized choir editions, and revocable read-only share links to enforce forwarding and export boundaries automatically.

---

## Release Highlights (v1.1.3)

| Release | Highlights |
| --- | --- |
| **v1.1.3** | Publication-grade **Pure Choral Jianpu** view; standard Chinese **Bass octave** notation; pure-black **stacked Voice 1 / Voice 2 divisi**; **independent divisi voice pitch scoring** in Practice mode; release announcement cards. |
| **v1.1.2** | Automatic choir score revision overwrite sync, improved divisi voice extraction, and grand-staff piano filtering. |
| **v1.0.0** | Full SATB mixed score view, 4-part mixer, transposition, headphone latency calibration, multi-page OMR proofing, and choir workspace. |

---

## Quick Start (Web / Desktop)

Requires Node.js 22+:

```bash
# Install dependencies
npm ci

# Start local web dev server (includes standalone practice view at #/practice/demo)
npm run dev

# Typecheck, unit tests, and production build
npm run typecheck
npm test
npm run build
```

For architecture and data contracts, see: [Architecture](docs/架构.md) · [Contracts](docs/choir/CONTRACTS.md) · [Running Guide](docs/choir/RUNNING.md)

---

## License & Acknowledgments

Licensed under the **MIT License** (see [LICENSE](LICENSE)). Built upon **[Dolce](https://github.com/lodebar2026/dolce)** (MIT License, Copyright (c) 2026 lodebar2026) and made possible by the following open-source projects and assets:

- **[Dolce](https://github.com/lodebar2026/dolce)** (MIT) — Unified score model, multi-format parsers, offline OMR, and engraving foundation
- **[Bravura / SMuFL](https://github.com/steinbergmedia/bravura)** (Steinberg, SIL OFL 1.1) — Music font and glyph metadata (see [LICENSE](LICENSE))
- **FluidR3 GM Piano Samples** (Frank Wen / midi-js-soundfonts, CC BY 3.0) — Offline piano accompaniment soundfont
- **[Pitchy](https://github.com/ianprime0509/pitchy)** (0BSD) — MPM pitch detection algorithm
- **[lamejs](https://github.com/zhuker/lamejs)** (LGPL-3.0) — Local MP3 encoder worker
- **[fflate](https://github.com/101arrowz/fflate)** (MIT), **[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)** (Apache-2.0), **[onnxruntime-web](https://github.com/microsoft/onnxruntime)**, **[pdf.js](https://mozilla.github.io/pdf.js/)**, **[CodeMirror 6](https://codemirror.net/)**, **[Tauri 2](https://tauri.app/)**, **[Vite](https://vite.dev/)**, **[TypeScript](https://www.typescriptlang.org/)**

See [docs/choir/DEPENDENCIES.md](docs/choir/DEPENDENCIES.md) for the full third-party license inventory.
