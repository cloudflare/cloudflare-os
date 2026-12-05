import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Button, Switch } from "@cloudflare/kumo";
import MeshBackground from "../../components/MeshBackground";
import {
  DEFAULT_HOME_BACKGROUND,
  MAX_BACKGROUND_IMAGE_BYTES,
  homeBackgroundStorageKey,
  parseHomeBackground,
  readHomeBackground,
  showsHomeContentPanel,
  type HomeBackground as Background,
} from "./homeBackgroundPreference";

export const HomeBackground = ({ userId, children }: { userId?: string; children: ReactNode }) => {
  const [background, setBackground] = useState(() => readHomeBackground(userId));
  const [error, setError] = useState("");
  const uploadVersion = useRef(0);
  useEffect(() => () => { uploadVersion.current++; }, []);

  const save = (next: Background) => {
    setBackground(next);
    setError("");
    if (!userId) return;
    try {
      localStorage.setItem(homeBackgroundStorageKey(userId), JSON.stringify(next));
    } catch {
      setError("The background changed, but this browser could not save it.");
    }
  };

  const upload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const version = ++uploadVersion.current;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
        file.size > MAX_BACKGROUND_IMAGE_BYTES) {
      setError("Choose a PNG, JPEG, or WebP image no larger than 1 MB.");
      return;
    }
    const reader = new FileReader();
    reader.addEventListener("error", () => {
      if (version === uploadVersion.current) setError("The image could not be read.");
    }, { once: true });
    reader.addEventListener("load", () => {
      if (version !== uploadVersion.current) return;
      const next = parseHomeBackground({ mode: "image", image: reader.result, showPanel: background.showPanel });
      if (next.mode !== "image") {
        setError("The image format is not supported.");
        return;
      }
      // Decode before replacing the existing background, so corrupt files do not get saved.
      const image = new Image();
      image.addEventListener("load", () => {
        if (version === uploadVersion.current) save(next);
      }, { once: true });
      image.addEventListener("error", () => {
        if (version === uploadVersion.current) setError("The image could not be opened.");
      }, { once: true });
      image.src = next.image;
    }, { once: true });
    reader.readAsDataURL(file);
  };

  return (
    <>
      {background.mode === "mesh" ? (
        <div aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden bg-kumo-base">
          <MeshBackground />
        </div>
      ) : (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          style={background.mode === "color" ? { backgroundColor: background.color } : undefined}>
          {background.mode === "image" && (
            <img src={background.image} alt="" className="h-full w-full object-cover" />
          )}
        </div>
      )}
      {/* Keep the composer mounted when switching the surrounding surface. */}
      <div className={showsHomeContentPanel(background) ? "w-full max-w-2xl rounded-xl bg-kumo-base p-4 sm:p-6" : "contents"}>
        {children}
      </div>
      <details className="relative z-10 mt-6 w-full max-w-2xl rounded-lg border border-kumo-line bg-kumo-base text-sm text-kumo-default shadow-sm sm:absolute sm:right-4 sm:top-3 sm:mt-0 sm:w-auto sm:max-w-[calc(100%-2rem)] sm:p-3">
        <summary className="cursor-pointer px-4 py-3 sm:p-0">Customize background</summary>
        <div className="flex min-w-0 flex-col gap-3 px-4 pb-4 sm:mt-3 sm:max-w-xs sm:p-0">
          <p className="text-xs text-kumo-subtle">Saved for your account in this browser. Images stay on this device.</p>
          <Switch label="Show content panel" checked={showsHomeContentPanel(background)}
            onCheckedChange={(showPanel) => {
              uploadVersion.current++;
              save({ ...background, showPanel });
            }} />
          <p className="text-xs text-kumo-subtle">Turn on a solid surface behind the content for busy backgrounds.</p>
          {/* Native color and file controls retain the platform's accessible picker behavior. */}
          <label className="flex items-center gap-2">
            Flat color
            <input type="color" aria-label="Background color"
              value={background.mode === "color" ? background.color : "#edf3ef"}
              onChange={(event) => {
                uploadVersion.current++;
                save({ mode: "color", color: event.target.value, showPanel: background.showPanel });
              }} />
          </label>
          <label className="flex flex-col gap-1">
            Image (PNG, JPEG, WebP; up to 1 MB)
            <input type="file" className="w-full min-w-0" accept="image/png,image/jpeg,image/webp" onChange={upload} />
          </label>
          <Button size="sm" onClick={() => { uploadVersion.current++; save(DEFAULT_HOME_BACKGROUND); }}>
            Restore default hex grid
          </Button>
          <p role="status" className="text-xs text-kumo-subtle">{error}</p>
        </div>
      </details>
    </>
  );
};
