# Chrome Web Store update — version 1.10.1

Adds guarded bulk receiving for EVA incoming-shipment tasks.

- Select individual tasks or automatically select tasks past a configurable deadline age.
- Review the current store and task count before receiving.
- Process up to 50 tasks sequentially with per-task queued, processing, completed, skipped, and failed states.
- Revalidate assignment and receive method immediately before each receipt.
- Stop a running batch and inspect the full audit before manually refreshing the overview.
- Switching stores starts with a clean selection.

Adds a Pickups page to the Tasks section:

- Purple EVA Buddy "Pickups" entry in the Tasks sidebar with a count for the selected store.
- Lists ready-for-pickup orders with customer, open balance and expiry.
- Start, verify (QR / code or manual) and complete a pickup, each behind an explicit confirmation.

Also includes reliability improvements across EVA Buddy's request capture and existing workflow helpers.
