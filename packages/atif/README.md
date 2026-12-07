# @learning-sdk/atif

Read and write ATIF v1.8 trajectories: documents, bundles with receipts, and archives. `learning-sdk` re-exports it.

```ts
import { exportAtif, ingestAtif } from "@learning-sdk/atif";

const bundle = ingestAtif(bytes);
const archive = exportAtif(bundle);
```

Invalid input raises a `LearningError` with code `INVALID_ATIF`.
