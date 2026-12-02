// Page plugin. The window page is a sandboxed signpost (connect-src 'none');
// this process serves the real UI on 127.0.0.1:3488. Export only the plugin.

import { startServer } from "./lib/server.mjs";

const PORT = 3488;

if (!globalThis.__magpieScheduleResume) {
  globalThis.__magpieScheduleResume = startServer({ port: PORT })
    .then((info) => {
      console.log(`[schedule-resume] http://127.0.0.1:${info.port}`);
      return info;
    })
    .catch((err) => {
      console.error("[schedule-resume]", err?.message || err);
      return null;
    });
}

export default {
  id: "magpie-schedule-resume",
  server: async () => {
    await globalThis.__magpieScheduleResume;
    return {};
  },
};
