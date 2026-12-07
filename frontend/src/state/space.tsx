import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { berthApi, classifyError } from "../api/client";
import type { DiskGauge, DockerInventory, StorageWorkspaceRaw } from "../api/types";
import { readCached, writeCached } from "./cache";
import { useFeedbackRuntime } from "./feedback";
import { useMachine, useMachineInternals } from "./machine";

export interface SpaceValue {
  storage: StorageWorkspaceRaw | null;
  volumes: DiskGauge[] | null;
  refreshStorage: (fresh?: boolean) => Promise<StorageWorkspaceRaw | null>;
}

const SpaceCtx = createContext<SpaceValue | null>(null);

export function SpaceProvider({ children }: { children: ReactNode }) {
  const { trackLoad, setReadError } = useFeedbackRuntime();
  const { refreshHeader } = useMachine();
  const { acceptMemory, acceptDocker } = useMachineInternals();
  const [storage, setStorage] = useState<StorageWorkspaceRaw | null>(() => readCached<StorageWorkspaceRaw>("storage"));
  const [volumes, setVolumes] = useState<DiskGauge[] | null>(() => readCached<DiskGauge[]>("volumes"));
  const storageRequest = useRef<{ fresh: boolean; promise: Promise<StorageWorkspaceRaw | null> } | null>(null);
  const storageReads = useRef(0);

  const refreshStorage = useCallback((fresh = false) => {
    const inflight = storageRequest.current;
    if (inflight && (!fresh || inflight.fresh)) return inflight.promise;
    const sequence = ++storageReads.current;
    const request = trackLoad(async () => {
      const [volRes, memRes, stRes] = await Promise.all([
        berthApi.getVolumes().catch(() => null),
        berthApi.sampleMemory(fresh).catch(() => null),
        berthApi.getStorage(fresh, true),
      ]);
      if (sequence !== storageReads.current) return stRes;
      if (memRes) acceptMemory(memRes);
      const nextVolumes = stRes.placement.disks?.length ? stRes.placement.disks : volRes;
      if (nextVolumes) {
        setVolumes(nextVolumes);
        writeCached("volumes", nextVolumes);
      }
      setStorage(stRes);
      writeCached("storage", stRes);
      setReadError("storage", null);
      const dk: DockerInventory = { ...stRes.docker, images: [], volumes: [], notes: [], build_cache: undefined };
      acceptDocker(dk);
      void refreshHeader();
      return stRes;
    })
      .catch((err: Error) => {
        if (sequence === storageReads.current) setReadError("storage", classifyError(err));
        return null;
      })
      .finally(() => {
        if (storageRequest.current?.promise === request) {
          storageRequest.current = null;
        }
      });
    storageRequest.current = { fresh, promise: request };
    return request;
  }, [acceptDocker, acceptMemory, refreshHeader, setReadError, trackLoad]);

  const value = useMemo<SpaceValue>(
    () => ({ storage, volumes, refreshStorage }),
    [storage, volumes, refreshStorage],
  );

  return <SpaceCtx.Provider value={value}>{children}</SpaceCtx.Provider>;
}

export function useSpace(): SpaceValue {
  const ctx = useContext(SpaceCtx);
  if (!ctx) throw new Error("useSpace must be used inside SpaceProvider");
  return ctx;
}
