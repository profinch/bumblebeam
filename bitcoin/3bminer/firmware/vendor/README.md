# vendor/

Registry components carried here with a patch, used in place of the registry's copy through `override_path` in
`main/idf_component.yml`. Each keeps the upstream version in its `idf_component.yml`; the changes are marked
`3BMiner patch` in the source.

| Component | Upstream | Patch |
|---|---|---|
| `usb_host_cdc_acm` | espressif/usb_host_cdc_acm 2.4.1 (esp-usb eb0f021); 2.5.0 has the same code | `cdc_acm_host_close()` no longer aborts when a board is gone from behind the hub: endpoint reset errors are logged, the interface release is retried for up to ~1 s, and if the interface is never released the device stays open and `ESP_ERR_INVALID_STATE` goes back to the caller. A failed IN poll while a board is opened returns an error instead of aborting; both interfaces are claimed before any poll, and a poll already submitted is stopped and its release retried before a failed open returns. A close that released one interface and not the other does not release the first again when it is retried. The BULK IN poll is not re-armed once its callback is taken away (close, failed open). Upstream `ESP_ERROR_CHECK` restarted the P4 head whenever a hub board lost power. |

Call `cdc_acm_host_close()` outside the driver's callbacks (head.c defers it to its own task): the release waits for
the driver's task to finish the in-flight transfer, which it cannot do while it is blocked in the callback.

