# FileSystem Service

The simulator exposes a virtual filesystem rooted at Android-like paths such as:

```text
/sdcard/Documents
/sdcard/Pictures
/sdcard/Download
```

Apps should use `FileSystemService`; benchmark/debug code can use `__SIM_FS__`.

```ts
import * as FileSystem from '@/os/FileSystemService';

await FileSystem.writeFile('/sdcard/Documents/report.txt', 'hello', { mimeType: 'text/plain' });
const blob = await FileSystem.readFile('/sdcard/Documents/report.txt');
FileSystem.listDirectory('/sdcard/Documents');
await FileSystem.deleteNode('/sdcard/Documents/report.txt');
```

Files and metadata live in the page's device server session (`device/fs.ts`), seeded from `public/sdcard` with session-scoped uploaded blobs and mirrored synchronously on the page by `os/FileSystemService.ts`. They survive reloads within the same tab and reset cleanly on `__SIM__.reset()`. Treat files as simulator state, not browser downloads.

See the service index for broader context: [README.md](README.md).
