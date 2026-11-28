import { logger } from "@/lib/logger";

/**
 * Thin wrapper over tesseract.js (WASM — no system Tesseract install, matching
 * the ffmpeg-static / yt-dlp-binary approach). One worker is created and reused
 * across every frame, then terminated via `close()`.
 *
 * OCR is inherently best-effort: an unreadable crop returns `null` rather than
 * throwing, so a few bad frames never fail the whole analysis job. We whitelist
 * digits (plus the decimal point Ultimate shows) and use single-line page
 * segmentation, since each crop is one percentage number.
 */

export interface DigitOcr {
  /** Read an integer percentage from a pre-cropped PNG, or null if illegible. */
  readPercent(pngPath: string): Promise<number | null>;
  close(): Promise<void>;
}

// tesseract.js is a heavy, optional dependency loaded lazily so the rest of the
// app (and the talking-head pipeline) never pays for it.
type TesseractWorker = {
  setParameters(p: Record<string, string>): Promise<unknown>;
  recognize(image: string): Promise<{ data: { text: string } }>;
  terminate(): Promise<unknown>;
};

function parsePercent(raw: string): number | null {
  // Keep digits and dots only; the % sign / colour styling is noise to us.
  const cleaned = raw.replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  // Ultimate renders one decimal place ("137.4"); the integer part is enough.
  const intPart = cleaned.split(".")[0];
  if (!intPart) return null;
  const n = Number(intPart);
  // Damage tops out below 1000%; anything outside that is an OCR misfire.
  if (!Number.isFinite(n) || n < 0 || n > 999) return null;
  return n;
}

class NoopOcr implements DigitOcr {
  async readPercent(): Promise<number | null> {
    return null;
  }
  async close(): Promise<void> {}
}

/**
 * Create a reusable digit OCR engine. If tesseract.js cannot be loaded or
 * initialised (e.g. offline, missing language data), returns a no-op engine so
 * the pipeline still runs — it simply yields no HUD readings.
 */
export async function createDigitOcr(): Promise<DigitOcr> {
  let worker: TesseractWorker;
  try {
    const mod = (await import("tesseract.js")) as unknown as {
      createWorker: (lang?: string) => Promise<TesseractWorker>;
    };
    worker = await mod.createWorker("eng");
    await worker.setParameters({
      tessedit_char_whitelist: "0123456789.",
      // PSM 7 = treat the image as a single text line.
      tessedit_pageseg_mode: "7",
    });
  } catch (e) {
    logger.warn("OCR unavailable; HUD percentages will not be read", { cause: e });
    return new NoopOcr();
  }

  return {
    async readPercent(pngPath: string): Promise<number | null> {
      try {
        const { data } = await worker.recognize(pngPath);
        return parsePercent(data.text ?? "");
      } catch (e) {
        logger.debug("OCR frame failed", { pngPath, cause: e });
        return null;
      }
    },
    async close(): Promise<void> {
      await worker.terminate().catch(() => {});
    },
  };
}

export const __test = { parsePercent };
