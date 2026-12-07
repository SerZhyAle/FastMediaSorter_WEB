# Conformance vectors - Web appId and sealed application settings standard

DEVICE-EXCHANGE 1.28, section 52, items GY to HC ([`../../SETTINGS-STANDARD-SEALED-2026-12-02.md`](../../SETTINGS-STANDARD-SEALED-2026-12-02.md)).
Rung 1 conformance vectors for `fms_web` (`product` `fms-web`) and `formatVersion` 2 sealed settings standards.
Sealed boxes use item DH (RFC 9180 HPKE Auth + AES-256-GCM) with context `settings:fms_web` and were self-verified
against [`../e2e-v1.json`](../e2e-v1.json). Rung 2 server frame transcripts are owed by FMS_Win (`fms-lite`).

| File | What it shows |
| --- | --- |
| `00-test-devices.json` | Synthetic test-only P-256 keys, `e2eKey` objects and item DG check codes for `dev-web-a`, `dev-web-b`, `dev-web-new` and `dev-web-tampered`. |
| `01-save-standard-sealed-request.json` | Valid `settings_save_standard` for `appId` `fms_web`, `formatVersion` 2, carrying the sealed box wrapper. |
| `02-save-standard-response.json` | Server `settings_saved` response, `appId` `fms_web`, `version` 1. |
| `03-get-standard-request.json` | `settings_get_standard` request for `fms_web`. |
| `04-get-standard-sealed-payload-response.json` | Server `settings_standard_payload` response carrying the stored sealed `formatVersion` 2 payload. |
| `05-refused-web-plaintext-incompatible.json` | `refused` `version-incompatible` when `fms_web` attempts `formatVersion` 1 plaintext. |
| `06-refused-sealed-invalid-payload.json` | `refused` `invalid-payload` for malformed sealed wrapper, empty/overfull `keys` or exceeded bound. |
| `07-web-exclusion-manifest.json` | Mandatory local exclusions (item EQ + `fms-web` excluded categories) and wire-valid kebab-case group ids for `fms_web`. |
| `08-clear-payload-expected.json` | Expected clear payload opened by `dev-web-a` and `dev-web-b` under `settings:fms_web`, plus negative check expectations. |

Bounds summary: clear inner settings JSON at most 65536 UTF-8 bytes; outer `formatVersion` 2 `settingsPayload` at most
122880 UTF-8 bytes; serialized control-stream frame within 262144 bytes (item T) in both directions.
