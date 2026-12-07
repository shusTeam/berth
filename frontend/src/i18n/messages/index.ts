import { zh as common1Zh, en as common1En } from "./common-1";
import { zh as common2Zh, en as common2En } from "./common-2";
import { zh as common3Zh, en as common3En } from "./common-3";
import { zh as common4Zh, en as common4En } from "./common-4";
import { zh as errorsZh, en as errorsEn } from "./errors";
import { zh as projects1Zh, en as projects1En } from "./projects-1";
import { zh as projects2Zh, en as projects2En } from "./projects-2";
import { zh as projects3Zh, en as projects3En } from "./projects-3";
import { zh as projects4Zh, en as projects4En } from "./projects-4";
import { zh as runtime1Zh, en as runtime1En } from "./runtime-1";
import { zh as runtime2Zh, en as runtime2En } from "./runtime-2";
import { zh as runtime3Zh, en as runtime3En } from "./runtime-3";
import { zh as settings1Zh, en as settings1En } from "./settings-1";
import { zh as settings2Zh, en as settings2En } from "./settings-2";
import { zh as settings3Zh, en as settings3En } from "./settings-3";
import { zh as settings4Zh, en as settings4En } from "./settings-4";
import { zh as settings5Zh, en as settings5En } from "./settings-5";
import { zh as ssh1Zh, en as ssh1En } from "./ssh-1";
import { zh as ssh2Zh, en as ssh2En } from "./ssh-2";
import { zh as ssh3Zh, en as ssh3En } from "./ssh-3";
import { zh as ssh4Zh, en as ssh4En } from "./ssh-4";
import { zh as ssh5Zh, en as ssh5En } from "./ssh-5";
import { zh as ssh6Zh, en as ssh6En } from "./ssh-6";
import { zh as ssh7Zh, en as ssh7En } from "./ssh-7";
import { zh as storageZh, en as storageEn } from "./storage";
import { zh as storage2Zh, en as storage2En } from "./storage-2";
import { zh as updaterZh, en as updaterEn } from "./updater";

export const ZH_MESSAGES = {
  ...common1Zh,
  ...common2Zh,
  ...common3Zh,
  ...common4Zh,
  ...errorsZh,
  ...projects1Zh,
  ...projects2Zh,
  ...projects3Zh,
  ...projects4Zh,
  ...runtime1Zh,
  ...runtime2Zh,
  ...runtime3Zh,
  ...settings1Zh,
  ...settings2Zh,
  ...settings3Zh,
  ...settings4Zh,
  ...settings5Zh,
  ...ssh1Zh,
  ...ssh2Zh,
  ...ssh3Zh,
  ...ssh4Zh,
  ...ssh5Zh,
  ...ssh6Zh,
  ...ssh7Zh,
  ...storageZh,
  ...storage2Zh,
  ...updaterZh,
} as const;

export type MessageKey = keyof typeof ZH_MESSAGES;

export const EN_MESSAGES: Record<MessageKey, string> = {
  ...common1En,
  ...common2En,
  ...common3En,
  ...common4En,
  ...errorsEn,
  ...projects1En,
  ...projects2En,
  ...projects3En,
  ...projects4En,
  ...runtime1En,
  ...runtime2En,
  ...runtime3En,
  ...settings1En,
  ...settings2En,
  ...settings3En,
  ...settings4En,
  ...settings5En,
  ...ssh1En,
  ...ssh2En,
  ...ssh3En,
  ...ssh4En,
  ...ssh5En,
  ...ssh6En,
  ...ssh7En,
  ...storageEn,
  ...storage2En,
  ...updaterEn,
};
