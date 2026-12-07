import { useEffect, useState } from "react";

/** 用窗口宽度近似主容器窄态；699px 保底窗下导航收成窄轨后工作区约 625px。 */
export function useNarrowWorkspace(): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 841);
  useEffect(() => {
    const update = () => setNarrow(window.innerWidth <= 841);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return narrow;
}
