import type { ConfirmationStore } from "../../../entities/federated-types/index.ts";
import type { LocalApp, ProbeBook, ProbeResult } from "../../../entities/microfrontend/index.ts";
import type { LogContext } from "../../../shared/models/logging.ts";
import type { ScriptSettings } from "../../init-settings/index.ts";

export type PublishedZip = { zipHash: string; previousProbe: ProbeResult | undefined };

export type RebuildContext = {
  log?: LogContext;
  apps: readonly LocalApp[];
  book: ProbeBook;
  confirmations: ConfirmationStore;
  published: Map<string, PublishedZip>;
  experimentalTspcApi?: boolean;
  settings: ScriptSettings & { rebuildCommand: string; envMode: string };
  refetchCommand(): string;
  typesDirectoryChanged?(consumer: string, alias?: string): void;
  persist(): void | PromiseLike<void>;
  rebuilt(name: string): void;
  signal?: AbortSignal;
  onFinishing?(): void;
};
