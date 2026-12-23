# LLP 0001 · What a plugin can do

### D1

Deliver confirmed moments. A prediction can disappear on rollback. Test one predicted pass that vanishes and one confirmed pass that survives. Preserve the insertion order of reader maps on rollback because a reader can use that order to break ties.

### D2

The plugin requests a presentation effect. The host decides whether to show it and owns consent, media access and device support.

### D3

A plugin runs as ordinary code in the host. Review its dependencies and capabilities before loading it. A narrow API alone cannot isolate untrusted JavaScript.

### D4

Retire a failing plugin independently. Verify a second plugin still receives the next valid moment. A blocking handler can still stall the host.

### D5

History rebuilds plugin state with outward effects suppressed. Test a history prefix, a live continuation and a new round. The state must remember the prefix without repeating its effects.

### D6

Two fresh instances consuming the same ordered moments and labels should request the same effects. Use frame numbers and round boundaries. Exclude measured execution time from comparisons.

### D7

Keep cards and pictures on the presentation side. Neither game state nor match results may depend on a local camera, display or permission.

### D8

The host chooses the catalog and defaults. Test the experience with the effect declined or unavailable.
