import { useState } from "react";
import { berthApi } from "../../../api/client";
import type { GitWorkspace } from "../../../api/types";
import { ActionButton, IconButton, Pressable } from "../../../ui/buttons";
import { VirtualList } from "../../../ui/data";
import { Checkbox, TextField } from "../../../ui/form";
import { EmptyState, Tooltip } from "../../../ui/overlays";
import { compactFileStatus, splitFilePath } from "./graph";
import { GitDiffView } from "./GitDiffView";
import { GitMiniGraph } from "./GitMiniGraph";
import type { GitPanelController } from "./types";
import { useI18n } from "../../../i18n";

type ChangedFile = NonNullable<GitWorkspace["changed_files"]>[number];

function GitFileRow({
  file,
  staged,
  active,
  ctl,
  onDiscard,
}: {
  file: ChangedFile;
  staged: boolean;
  active: boolean;
  ctl: GitPanelController;
  onDiscard: (path: string) => void;
}) {
  const { t } = useI18n();
  const status = compactFileStatus(staged ? file.index_status : "", staged ? "" : file.worktree_status || file.index_status, t);
  const { base, dir } = splitFilePath(file.path);
  const selectFile = () => ctl.loadFileDiff(file.path, staged);
  return (
    <div className="pj-git-file-row" data-selected={active ? "true" : undefined}>
      <Checkbox
        label={staged ? t("projects.git.unstageFile", { path: file.path }) : t("projects.git.stageFile", { path: file.path })}
        checked={staged}
        onChange={() =>
          void ctl.run(`${staged ? "unstage" : "stage"}:${file.path}`, async () => {
            if (staged) await berthApi.unstageGitFiles(ctl.path, [file.path]);
            else await berthApi.stageGitFiles(ctl.path, [file.path]);
            return "";
          })
        }
      />
      <Tooltip label={status.title}>
        <span className="pj-git-file-status" data-tone={status.tone}>{status.code}</span>
      </Tooltip>
      <Tooltip label={file.original_path ? `${file.original_path} → ${file.path}` : file.path}>
        <Pressable
          className="pj-git-file-name"
          onClick={selectFile}
        >
          <span className="pj-git-file-base">{base}</span>
          {dir ? <span className="pj-git-file-dir">{dir}</span> : null}
        </Pressable>
      </Tooltip>
      <span className="pj-git-file-actions">
        {!staged ? <IconButton icon="trash" label={t("projects.git.discardFileTip", { path: file.path })} onClick={() => onDiscard(file.path)} /> : null}
        <IconButton icon="external" label={t("projects.git.openFileEditorTip", { path: file.path })} onClick={() => ctl.openFileInEditor(file.path)} />
      </span>
    </div>
  );
}

export function GitStatusSection({
  ctl,
  onDiscard,
}: {
  ctl: GitPanelController;
  onDiscard: (path: string) => void;
}) {
  const { t } = useI18n();
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);

  const fileRow = (file: ChangedFile, staged: boolean) => (
    <GitFileRow
      file={file}
      staged={staged}
      ctl={ctl}
      onDiscard={onDiscard}
      active={ctl.selectedFile !== null && ctl.selectedFile.path === file.path && ctl.selectedFile.staged === staged}
    />
  );

  return (
    <div className="pj-git-status">
      <div className="pj-git-workcopy">
        <div className="pj-git-files-col">
          <section className="pj-git-file-pane" aria-label={t("projects.v2.stagedFilesAria")}>
            <div className="pj-git-pane-head">
              <span>{t("projects.git.stagedTitle", { count: ctl.stagedFiles.length })}</span>
              {ctl.stagedFiles.length > 0 ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={ctl.pending("unstageAll")}
                  onClick={() =>
                    void ctl.run("unstageAll", async () => {
                      await berthApi.unstageGitFiles(ctl.path, []);
                      return t("projects.git.toastUnstagedAll");
                    })
                  }
                >
                  {t("projects.git.unstageAllBtn")}
                </ActionButton>
              ) : null}
            </div>
            {ctl.stagedFiles.length === 0 ? (
              <div className="pj-git-file-list"><EmptyState summary={t("projects.git.stagedEmpty")} /></div>
            ) : (
              <VirtualList
                className="pj-git-file-list"
                items={ctl.stagedFiles}
                itemHeight={29}
                getKey={(file) => `s:${file.path}`}
                renderItem={(file) => fileRow(file, true)}
              />
            )}
          </section>

          <section className="pj-git-file-pane" aria-label={t("projects.v2.unstagedFilesAria")}>
            <div className="pj-git-pane-head">
              <span>{t("projects.git.unstagedTitle", { count: ctl.unstagedFiles.length })}</span>
              {ctl.unstagedFiles.length > 0 ? (
                <ActionButton
                  size="sm"
                  variant="ghost"
                  busy={ctl.pending("stageAll")}
                  onClick={() =>
                    void ctl.run("stageAll", async () => {
                      await berthApi.stageGitFiles(ctl.path, []);
                      return t("projects.git.toastStagedAll");
                    })
                  }
                >
                  {t("projects.git.stageAllBtn")}
                </ActionButton>
              ) : null}
            </div>
            {ctl.unstagedFiles.length === 0 ? (
              <div className="pj-git-file-list">
                <EmptyState summary={ctl.changedCount === 0 ? t("projects.git.unstagedEmptyClean") : t("projects.git.unstagedEmptyStaged")} />
              </div>
            ) : (
              <VirtualList
                className="pj-git-file-list"
                items={ctl.unstagedFiles}
                itemHeight={29}
                getKey={(file) => `u:${file.path}`}
                renderItem={(file) => fileRow(file, false)}
              />
            )}
          </section>
        </div>

        <div className="pj-git-diff-col">
          <GitDiffView
            projectDir={ctl.path}
            diff={ctl.fileDiff}
            loading={ctl.diffLoading}
            detached
            onError={ctl.setReadError}
            actions={
              ctl.fileDiff ? (
                ctl.fileDiff.staged ? (
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void ctl.run(`unstage:${ctl.fileDiff!.path}`, async () => {
                        await berthApi.unstageGitFiles(ctl.path, [ctl.fileDiff!.path]);
                        return "";
                      })
                    }
                  >
                    {t("projects.git.unstageBtn")}
                  </ActionButton>
                ) : (
                  <ActionButton
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      void ctl.run(`stage:${ctl.fileDiff!.path}`, async () => {
                        await berthApi.stageGitFiles(ctl.path, [ctl.fileDiff!.path]);
                        return "";
                      })
                    }
                  >
                    {t("projects.git.stageThisBtn")}
                  </ActionButton>
                )
              ) : undefined
            }
          />
        </div>
      </div>

      <GitMiniGraph
        nodes={ctl.graphNodes}
        defaultOpen={ctl.changedCount === 0}
        onOpenHistory={() => ctl.setSection("history")}
        onSelectCommit={(hash) => {
          ctl.setSelectedHash(hash);
          ctl.setSection("history");
        }}
      />

      {ctl.outcome("commit")}
      {ctl.outcome("stageAll")}
      {ctl.outcome("unstageAll")}

      <div className="pj-git-commit-bar">
        <div className="pj-git-commit-input">
          <TextField aria-label={t("projects.git.commitMsgAria")} placeholder={t("projects.v2.commitMsgPlaceholderShort")} value={message} onChange={(event) => setMessage(event.target.value)} />
        </div>
        <Checkbox label="Amend" checked={amend} onChange={setAmend} />
        <ActionButton
          size="sm"
          variant="primary"
          busy={ctl.pending("commit")}
          disabled={(ctl.stagedFiles.length === 0 && !amend) || !message.trim() || (ctl.busy && !ctl.pending("commit"))}
          disabledReason={
            ctl.busy && !ctl.pending("commit")
              ? t("projects.git.busyReason")
              : ctl.stagedFiles.length === 0 && !amend
                ? t("projects.git.commitNeedStagedReason")
                : !message.trim()
                  ? t("projects.git.commitNeedMsgReason")
                  : undefined
          }
          onClick={() =>
            void ctl.run("commit", async () => {
              const out = await berthApi.commitStagedGit(ctl.path, message.trim(), amend);
              setMessage("");
              setAmend(false);
              await ctl.onChanged();
              return out || t("projects.git.toastCommitted");
            })
          }
        >
          {amend ? t("projects.git.amendBtn") : t("projects.git.commitCountBtn", { count: ctl.stagedFiles.length })}
        </ActionButton>
      </div>
    </div>
  );
}
