# Production Log: goblin-assassin

## 2026-08-27 - idle-v1 draft

- Input reference: user-provided goblin assassin example image in chat.
- Generation mode: built-in image_gen.
- Output from generator: `art-pipeline/previews/goblin-assassin-idle-v1-raw.png`.
- Issue found in generator output: baked checkerboard background.
- Cleanup step: `prepare_sprite_frame.py` removed edge-connected checkerboard pixels and reframed the sprite into a 256x256 transparent master frame.
- Animation assembly: `make_idle_sheet.py` created a 4-frame horizontal idle sheet from the cleaned base frame.
- Final source: `art-pipeline/sources/monsters/goblins/goblin-assassin/idle-v1.png`.
- Validation report: `art-pipeline/previews/goblin-assassin-idle-validation.json`.
- Technical status: pass.
- Visual approval status: pending human approval.

Notes: frames 1 and 3 use a minimal 1px vertical bob. Replace this with hand-authored or generated frame variants if a more expressive idle is required before approval.

## 2026-08-27 - background cleanup v2

- Problem: the first cleanup removed the checkerboard/solid background but kept small light matte pixels around the sprite silhouette.
- Pipeline change: `prepare_sprite_frame.py` now removes edge-connected background with 8-neighbor flood fill, removes disconnected alpha specks, and strips small light neutral fringe components near transparency.
- Validation change: `validate_sprite_asset.py` now reports `edgeFringeCandidates` per frame to flag future white matte residue.
- Final source updated in place: `idle-v1-frame0.png` and `idle-v1.png`.
- Backups kept: `idle-v1-frame0-before-bg-clean-v1.png` and `idle-v1-before-bg-clean-v1.png`.
- Technical status after cleanup: pass.
