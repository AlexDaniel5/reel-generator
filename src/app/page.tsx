import { ReelsApp } from "@/components/ReelsApp";
import { config } from "@/lib/config";

// Read settings when the page is opened, not when the app was built.
export const dynamic = "force-dynamic";

export default function Home() {
  return <ReelsApp defaultCaptionStyle={config.render.captionStyle} />;
}
