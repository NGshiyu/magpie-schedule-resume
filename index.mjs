// Page plugin. Magpie calls server() in the host process. The window page is a
// sandboxed signpost (connect-src 'none'); the real UI is http://127.0.0.1:<port>.

import { startServer } from "./lib/server.mjs";

const PORT = 3488;
const key = "__magpieScheduleResume";

function chosenPort(options) {
  const value = Number(options?.port);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : PORT;
}

export default {
  id: "magpie-schedule-resume",
  async server(_input, options) {
    // Queries launched by this plugin must not start another scheduler or wait for ownership.
    if (process.env.MAGPIE_SCHEDULE_RESUME_CLIENT === "1") return {};
    if (!globalThis[key]) {
      const port = chosenPort(options);
      globalThis[key] = startServer({ port }).then(
        (info) => {
          console.log(`[schedule-resume] http://127.0.0.1:${info.port}`);
          return info;
        },
        (err) => {
          globalThis[key] = null;
          console.error("[schedule-resume]", err?.message || err);
          throw err;
        },
      );
    }
    // A busy port retries in the background. Don't hold the host until it frees.
    await Promise.race([globalThis[key], new Promise((resolve) => setTimeout(resolve, 3000))]);
    return {};
  },
};
