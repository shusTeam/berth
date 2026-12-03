import { zh as commonZh, en as commonEn } from "./common";
import { zh as updaterZh, en as updaterEn } from "./updater";
import { zh as errorsZh, en as errorsEn } from "./errors";
import { zh as settingsZh, en as settingsEn } from "./settings";
import { zh as runtimeZh, en as runtimeEn } from "./runtime";
import { zh as projectsZh, en as projectsEn } from "./projects";
import { zh as storageZh, en as storageEn } from "./storage";
import { zh as sshZh, en as sshEn } from "./ssh";

export const ZH_MESSAGES = {
  ...commonZh,
  ...updaterZh,
  ...errorsZh,
  ...settingsZh,
  ...runtimeZh,
  ...projectsZh,
  ...storageZh,
  ...sshZh,
} as const;

export type MessageKey = keyof typeof ZH_MESSAGES;

export const EN_MESSAGES: Record<MessageKey, string> = {
  ...commonEn,
  ...updaterEn,
  ...errorsEn,
  ...settingsEn,
  ...runtimeEn,
  ...projectsEn,
  ...storageEn,
  ...sshEn,
};
