// What a recording is, as far as its capture events go: the phase it is in, when it started, how
// long it has been paused, the draft line, the meter, the error. All of it is decided here, as a
// pure function of the recording and the event, so the transitions can be tested without a
// terminal, a helper or a clock.
//
// What the reducer can't do — write a line to disk, mark a pause in meta.json, redraw — it names
// as effects, and the caller does them in order.

/**
 * What one capture event does to a recording: the fields to set (`patch`) and the effects to do
 * (`effects`), in order. Reads `rec` and leaves it alone.
 *
 * `now` is when the event arrived, which is what a pause is measured by.
 */
export function applyCaptureEvent(rec, event, now = Date.now()) {
  const patch = {};
  const effects = [];
  if (!event || typeof event !== "object") return { patch, effects };

  switch (event.type) {
    case "status": {
      if (event.state === "downloading") {
        patch.phase = "downloading";
        patch.downloadPercent = event.percent ?? rec.downloadPercent;
      } else if (event.state === "listening") {
        // The first "listening" is the audio clock every line's time is measured from.
        if (event.startedAt && !rec.startedAt) {
          patch.startedAt = event.startedAt;
          effects.push({ kind: "started", at: event.startedAt });
        }
        if (event.locale) patch.locale = event.locale;
        if (rec.pausedAt) {
          patch.pausedMs = (rec.pausedMs ?? 0) + (now - rec.pausedAt);
          patch.pausedAt = null;
          effects.push({ kind: "resumed", at: now });
        }
        if (rec.phase !== "stopping") patch.phase = "listening";
      } else if (event.state === "paused") {
        if (!rec.pausedAt) {
          patch.pausedAt = now;
          effects.push({ kind: "paused", at: now });
        }
        if (rec.phase !== "stopping") patch.phase = "paused";
      } else if ((event.state === "starting" || event.state === "preparing") && rec.phase !== "stopping") {
        patch.phase = event.state;
      }
      // "stopped" says the audio ended; the last lines may still be on their way, and the caller
      // ends the recording when the capture exits, not here.
      break;
    }
    case "draft":
      patch.draft = event.text || "";
      patch.draftFinal = event.final || 0;
      effects.push({ kind: "draft" });
      break;
    case "final":
      effects.push({ kind: "line", event });
      patch.draft = "";
      patch.draftFinal = 0;
      break;
    case "level":
      patch.levelDb = event.db;
      break;
    case "error":
      patch.phase = "error";
      patch.error = event.message || "Capture failed.";
      break;
    default:
      break;
  }
  return { patch, effects };
}
