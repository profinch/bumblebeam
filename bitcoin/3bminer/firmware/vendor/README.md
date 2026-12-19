# vendor/

Registry components carried here with a patch, used in place of the registry's copy through `override_path` in
`main/idf_component.yml`. Each keeps the upstream version in its `idf_component.yml`; the changes are marked
`3BMiner patch` in the source.

| Component | Upstream | Patch |
|---|---|---|
| `usb_host_cdc_acm` | espressif/usb_host_cdc_acm 2.4.1 (esp-usb eb0f021); 2.5.0 has the same code | `cdc_acm_host_close()` no longer aborts when a board is gone from behind the hub: endpoint reset errors are logged, the interface release is retried for up to ~1 s, and if the interface is never released the device stays open and `ESP_ERR_INVALID_STATE` goes back to the caller. A failed IN poll while a board is opened returns an error instead of aborting. Upstream `ESP_ERROR_CHECK` restarted the P4 head whenever a hub board lost power. |

Call `cdc_acm_host_close()` outside the driver's callbacks (head.c defers it to its own task): the release waits for
the driver's task to finish the in-flight transfer, which it cannot do while it is blocked in the callback.

| `idf-5.5/usb` | ESP-IDF v5.5.6 `components/usb` (release/v5.5 has the same code on 2026-12-19), without its tests | `hcd_dwc.c`: `hcd_dwc_fsls_only(true)` (called by head.c) sets HCFG.FSLSSupp again on every root-port power-on: the recovery after a hub lost power soft-resets the core and the hub came back at High Speed, its boards refused. `ext_hub.c` `device_release()`: a second RELEASE for a hub already released is skipped instead of failing the `waiting_release` assert. `ext_hub_process()` queues it when a hub vanishes mid-transfer (`handle_device()` / `device_enable_int_ep()` re-add RELEASE in the same pass that clears the flag): the P4 restarted whenever the CH334 hub lost power. Taken in by `firmware/CMakeLists.txt` (EXTRA_COMPONENT_DIRS) for the P4 only; it must match the IDF the P4 builds with (`boards/p4-mini/idf`): re-copy and re-patch on an IDF update. |
