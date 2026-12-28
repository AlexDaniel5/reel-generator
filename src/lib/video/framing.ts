import { config } from "@/lib/config";
import type { CaptionLook, ClipSegment, CropSettings, VideoMetadata } from "@/types";

type CaptionPosition = NonNullable<CaptionLook["position"]>;

export const TARGET_WIDTH = 1080;
export const TARGET_HEIGHT = 1920;
const TARGET_AR = 9 / 16;

/**
 * Strategy for choosing the crop rectangle used to reframe a landscape (or
 * arbitrary) source into a vertical 9:16 clip. Swapping in a face/subject
 * tracker later means implementing this interface - nothing else changes.
 */
export interface VideoFramingStrategy {
  readonly name: string;
  getCrop(video: VideoMetadata, segment: ClipSegment): CropSettings;
}

/**
 * MVP strategy: take the tallest 9:16 rectangle that fits, centered
 * horizontally and vertically. Works for any source aspect ratio.
 */
export class CenterCropStrategy implements VideoFramingStrategy {
  readonly name = "center";

  getCrop(video: VideoMetadata, _segment: ClipSegment): CropSettings {
    const { width, height } = video;
    const srcAr = width / height;

    let cropW: number;
    let cropH: number;

    if (srcAr > TARGET_AR) {
      // Source is wider than 9:16 → full height, crop width.
      cropH = height;
      cropW = Math.round(height * TARGET_AR);
    } else {
      // Source is taller/narrower → full width, crop height.
      cropW = width;
      cropH = Math.round(width / TARGET_AR);
    }

    // Clamp to source bounds and keep even dimensions (H.264 requirement).
    cropW = Math.min(width, cropW) & ~1;
    cropH = Math.min(height, cropH) & ~1;

    const x = Math.max(0, Math.floor((width - cropW) / 2));
    const y = Math.max(0, Math.floor((height - cropH) / 2));

    return {
      x,
      y,
      width: cropW,
      height: cropH,
      targetWidth: TARGET_WIDTH,
      targetHeight: TARGET_HEIGHT,
    };
  }
}

export function getFramingStrategy(): VideoFramingStrategy {
  // Only one crop strategy today; future strategies would be selected here.
  return new CenterCropStrategy();
}

/**
 * "Letterbox / fit" layout: the whole horizontal video is scaled down and
 * centered inside the 9:16 frame, leaving bands above and below for the title
 * and captions (rendered on a solid background). This shows the full frame
 * rather than zooming into a slice.
 */
export interface FitLayout {
  videoWidth: number;
  videoHeight: number;
  x: number; // top-left of the video within the target canvas
  y: number;
  targetWidth: number;
  targetHeight: number;
}

export function computeFitLayout(video: VideoMetadata): FitLayout {
  // Cap the video height so there's always room for the title/caption bands.
  const maxVideoHeight = 1360;

  let w = TARGET_WIDTH;
  let h = Math.round((TARGET_WIDTH * video.height) / video.width);
  if (h > maxVideoHeight) {
    h = maxVideoHeight;
    w = Math.round((maxVideoHeight * video.width) / video.height);
  }
  // Even dimensions for H.264.
  w = Math.min(TARGET_WIDTH, w) & ~1;
  h = Math.min(TARGET_HEIGHT, h) & ~1;

  const x = Math.floor((TARGET_WIDTH - w) / 2);
  const y = Math.floor((TARGET_HEIGHT - h) / 2);

  return {
    videoWidth: w,
    videoHeight: h,
    x,
    y,
    targetWidth: TARGET_WIDTH,
    targetHeight: TARGET_HEIGHT,
  };
}

/** The part of the source that is shown sharp, and where it goes in the frame. */
export interface BlurLayout {
  crop: { x: number; y: number; width: number; height: number };
  /** Top of the picture, which is as wide as the frame. */
  y: number;
  height: number;
}

/** 3:4. Most of the frame, for a good half of a wide picture's width. */
const BLUR_PICTURE_HEIGHT = 1440;

/**
 * "Blur" layout: the sides of a wide video are cut off so that the rest covers
 * most of the frame, and what is left above and below is filled with a blurred
 * copy. A video taller than 3:4 keeps its shape, up to the full frame.
 */
export function computeBlurLayout(video: VideoMetadata): BlurLayout {
  const { width, height } = video;
  const natural = Math.max(BLUR_PICTURE_HEIGHT, (TARGET_WIDTH * height) / width);
  // Strips too thin to look intended are left out. A multiple of four has even margins.
  const shown = natural > TARGET_HEIGHT - 100 ? TARGET_HEIGHT : Math.round(natural) & ~3;
  const ar = TARGET_WIDTH / shown;
  const cropW = Math.min(width, Math.round(height * ar)) & ~1;
  const cropH = Math.min(height, Math.round(width / ar)) & ~1;
  return {
    crop: {
      x: Math.floor((width - cropW) / 2),
      y: Math.floor((height - cropH) / 2),
      width: cropW,
      height: cropH,
    },
    y: (TARGET_HEIGHT - shown) / 2,
    height: shown,
  };
}

/** Where the whole source picture ends up in the finished frame. Cropped, it sticks out. */
export function picturePlacement(video: VideoMetadata, segment: ClipSegment) {
  if (config.render.framing === "blur") {
    const { crop, y, height } = computeBlurLayout(video);
    const scale = { x: TARGET_WIDTH / crop.width, y: height / crop.height };
    return {
      x: -crop.x * scale.x,
      y: y - crop.y * scale.y,
      width: video.width * scale.x,
      height: video.height * scale.y,
    };
  }
  if (config.render.framing === "crop") {
    const crop = getFramingStrategy().getCrop(video, segment);
    const scale = { x: crop.targetWidth / crop.width, y: crop.targetHeight / crop.height };
    return {
      x: -crop.x * scale.x,
      y: -crop.y * scale.y,
      width: video.width * scale.x,
      height: video.height * scale.y,
    };
  }
  const fit = computeFitLayout(video);
  return { x: fit.x, y: fit.y, width: fit.videoWidth, height: fit.videoHeight };
}

/**
 * Parts of a 1080x1920 frame that TikTok, Reels and Shorts cover with their own
 * interface (account name and description below, buttons on the right, tabs
 * above). None of them publishes one fixed box and published guides differ by
 * tens of pixels, so treat these as approximate.
 */
export const APP_UI = { top: 130, bottom: 320, side: 120 };

/** A horizontal band that text must stay inside. */
export interface TextRegion {
  top: number;
  bottom: number;
  maxWidth: number;
}

const BAND_GAP = 24; // space between text and the video's edge
const EDGE_GAP = 40; // space between text and the edge of the frame

/** Where the text of a reel goes. */
export interface TextPlan {
  /** Null for a layout that shows no title. */
  title: TextRegion | null;
  caption: TextRegion;
  /** The captions are drawn over the picture, not on a plain band. */
  captionOnVideo: boolean;
}

const TITLE_WIDTH = TARGET_WIDTH - 2 * 60;
const CAPTION_WIDTH = TARGET_WIDTH - 2 * APP_UI.side;
/** Room for two lines of captions. */
const CAPTION_HEIGHT = 230;

/**
 * Captions on the picture of a "blur" layout, and nothing else in the way of it.
 * At the bottom they stay just above where games put their own subtitles.
 */
export function blurTextPlan(position: CaptionPosition): TextPlan {
  const middle = { top: 440, middle: 960, bottom: 1400 }[position];
  return {
    title: null,
    caption: {
      top: middle - CAPTION_HEIGHT / 2,
      bottom: middle + CAPTION_HEIGHT / 2,
      maxWidth: CAPTION_WIDTH,
    },
    captionOnVideo: true,
  };
}

/** Text over a video that fills the frame. Faces are mostly in the upper middle. */
export function cropTextPlan(position: CaptionPosition): TextPlan & { title: TextRegion } {
  const middle = { top: 520, middle: 1060, bottom: 1400 }[position];
  return {
    title: { top: APP_UI.top + 10, bottom: 430, maxWidth: TITLE_WIDTH },
    caption: { top: middle - 160, bottom: middle + 160, maxWidth: CAPTION_WIDTH },
    captionOnVideo: true,
  };
}

/**
 * Text around a fitted video: the title above it, and the captions below it, or
 * wherever they were asked for. A tall source leaves only thin bands. The title
 * then uses the whole one, but captions down there would be behind the app's own
 * text, so they go on the lower part of the picture instead.
 */
export function fitTextPlan(
  fit: FitLayout,
  position: CaptionPosition = "bottom",
  minHeight = 200,
): TextPlan & { title: TextRegion } {
  const videoBottom = fit.y + fit.videoHeight;
  const titleBottom = fit.y - BAND_GAP;
  const captionTop = videoBottom + BAND_GAP;
  const safeBottom = fit.targetHeight - APP_UI.bottom;
  const title = {
    top: titleBottom - APP_UI.top >= minHeight ? APP_UI.top : EDGE_GAP,
    bottom: titleBottom,
    maxWidth: TITLE_WIDTH,
  };
  const caption = (top: number, bottom: number) => ({ top, bottom, maxWidth: CAPTION_WIDTH });

  const roomBelow = safeBottom - captionTop >= minHeight;
  if (position === "bottom" && roomBelow) {
    return { title, caption: caption(captionTop, safeBottom), captionOnVideo: false };
  }
  if (position === "top") {
    const split = titleBottom - CAPTION_HEIGHT;
    // Under the title if both have room there, or else on the video's upper edge.
    return split - BAND_GAP - title.top >= minHeight
      ? {
          title: { ...title, bottom: split - BAND_GAP },
          caption: caption(split, titleBottom),
          captionOnVideo: false,
        }
      : {
          title,
          caption: caption(fit.y + BAND_GAP, fit.y + BAND_GAP + CAPTION_HEIGHT),
          captionOnVideo: true,
        };
  }
  // "Middle" is the lower part of a wide picture, and the actual middle of a tall one.
  const bottom =
    position === "middle" && !roomBelow
      ? 1060 + CAPTION_HEIGHT / 2
      : Math.min(videoBottom - BAND_GAP, safeBottom);
  return { title, caption: caption(bottom - CAPTION_HEIGHT, bottom), captionOnVideo: true };
}
