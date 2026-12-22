# LLP 0002 · Requests and the test kit

### D1

Send plain data through the [moment bus](../../sdk/extensions/moments.mts). Test that later mutation by the caller cannot change what the host received.

### D2

Validate request shape, bounds and scope. Exercise refusal and any documented truncation. A valid request can still be declined by a host.

### D3

Record every new request kind in [playPlugin](../../sdk/extensions/kit.mts). Check the payload, frame, count and fault totals. Include standing requests, such as pictures, separately from responses to individual moments. Verify a history-only run cannot replay live effects.
