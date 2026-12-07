import { useEffect, useState } from "react";
import { berthApi, onDesktopEvent } from "../api/client";
import type { UpdaterSnapshot } from "../api/types";

/** 订阅 Wails 3 原生自更新状态快照与实时进度事件。 */
export function useAppUpdate() {
  const [updaterSnap, setUpdaterSnap] = useState<UpdaterSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const off = onDesktopEvent<UpdaterSnapshot>("updater:state", (next) => {
      if (active && next) setUpdaterSnap(next);
    });
    if (typeof berthApi.getUpdaterSnapshot === "function") {
      void berthApi
        .getUpdaterSnapshot()
        .then((res) => {
          if (active && res) setUpdaterSnap(res);
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
      off();
    };
  }, []);

  return { updaterSnap };
}
