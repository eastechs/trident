import { useCallback, useEffect, useRef, useState } from "react";
import { useBlocker } from "react-router-dom";
import type { EditorHandle } from "@/components/editor";
import { api_get, api_put } from "@/lib/api";

type SaveStatus = "idle" | "saving" | "saved";

export function useDocumentSaves(projectId: string) {
  const [tabContent, setTabContent] = useState<Record<string, string>>({});
  const [dirtyTabs, setDirtyTabs] = useState<Record<string, boolean>>({});
  const [saveStatus, setSaveStatus] = useState<Record<string, SaveStatus>>({});
  const [autosaveEnabled, setAutosaveEnabled] = useState(true);
  const editorRefs = useRef<Record<string, EditorHandle | null>>({});
  const baseline = useRef<Record<string, string>>({});
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const pending = useRef(new Map<string, Promise<boolean>>());

  useEffect(() => {
    const active = timers.current;
    api_get<{ enabled: boolean }>("/api/settings/autosave")
      .then((data) => setAutosaveEnabled(data.enabled))
      .catch(console.error);
    return () => active.forEach(clearTimeout);
  }, []);

  const cancelTimer = useCallback((id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
  }, []);

  const toggleAutosave = useCallback(
    (enabled: boolean) => {
      if (!enabled) timers.current.forEach((_, id) => cancelTimer(id));
      setAutosaveEnabled(enabled);
      api_put("/api/settings/autosave", { enabled }).catch(console.error);
    },
    [cancelTimer],
  );

  const markSaved = useCallback((id: string, content: string) => {
    baseline.current[id] = content;
    setTabContent((prev) => ({ ...prev, [id]: content }));
    setDirtyTabs((prev) => ({ ...prev, [id]: false }));
  }, []);

  // The editor polls for changes once a second. Read its live value before
  // closing, even if the dirty indicator has not caught up yet.
  const hasChanges = useCallback((id: string) => {
    const content = editorRefs.current[id]?.getMarkdown();
    return content != null && content !== baseline.current[id];
  }, []);

  const saveDocument = useCallback(
    async (id: string): Promise<boolean> => {
      // Serialize writes for this document, then sample again in case another
      // keystroke arrived while an earlier request was in flight.
      while (pending.current.has(id)) {
        if (!(await pending.current.get(id))) return false;
      }
      const content = editorRefs.current[id]?.getMarkdown();
      if (content == null || content === baseline.current[id]) return true;
      cancelTimer(id);
      setSaveStatus((prev) => ({ ...prev, [id]: "saving" }));
      const request = api_put(
        `/api/projects/${projectId}/documents/${id}/content`,
        { content },
      )
        .then(() => {
          markSaved(id, content);
          if (hasChanges(id)) {
            setDirtyTabs((prev) => ({ ...prev, [id]: true }));
            setSaveStatus((prev) => ({ ...prev, [id]: "idle" }));
          } else {
            setSaveStatus((prev) => ({ ...prev, [id]: "saved" }));
            cancelTimer(id);
            timers.current.set(
              id,
              setTimeout(() => {
                timers.current.delete(id);
                setSaveStatus((prev) => ({ ...prev, [id]: "idle" }));
              }, 2000),
            );
          }
          return true;
        })
        .catch((error) => {
          console.error("Failed to save document", error);
          setSaveStatus((prev) => ({ ...prev, [id]: "idle" }));
          setDirtyTabs((prev) => ({ ...prev, [id]: true }));
          window.alert(
            "Couldn’t save the document. Your changes are still open. Please try saving again.",
          );
          return false;
        })
        .finally(() => pending.current.delete(id));
      pending.current.set(id, request);
      return request;
    },
    [cancelTimer, hasChanges, markSaved, projectId],
  );

  const handleContentChange = useCallback(
    (id: string, markdown: string) => {
      const dirty = markdown !== baseline.current[id];
      setDirtyTabs((prev) => ({ ...prev, [id]: dirty }));
      cancelTimer(id);
      if (!pending.current.has(id))
        setSaveStatus((prev) => ({ ...prev, [id]: "idle" }));
      if (autosaveEnabled && (dirty || pending.current.has(id))) {
        timers.current.set(
          id,
          setTimeout(() => void saveDocument(id), 2000),
        );
      }
    },
    [autosaveEnabled, cancelTimer, saveDocument],
  );

  const flush = useCallback(
    async (ids: string[]) => {
      for (const id of ids) {
        if (!(await saveDocument(id))) return false;
      }
      // Stay in the view if the user continued typing during the save.
      return !ids.some(hasChanges);
    },
    [hasChanges, saveDocument],
  );

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      currentLocation.pathname !== nextLocation.pathname &&
      (pending.current.size > 0 ||
        Object.keys(editorRefs.current).some(hasChanges)),
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    let active = true;
    const ids = Object.keys(editorRefs.current);
    if (
      !autosaveEnabled &&
      ids.some(hasChanges) &&
      !window.confirm(
        "Save your changes before leaving? Cancel to keep editing.",
      )
    ) {
      blocker.reset();
      return;
    }
    void flush(ids).then((saved) => {
      if (!active) return;
      if (saved) blocker.proceed();
      else blocker.reset();
    });
    return () => {
      active = false;
    };
  }, [autosaveEnabled, blocker, flush, hasChanges]);

  const closeEditor = useCallback(
    async (id: string) => {
      if (!(await flush([id]))) return false;
      cancelTimer(id);
      delete baseline.current[id];
      delete editorRefs.current[id];
      setTabContent((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setSaveStatus((prev) => ({ ...prev, [id]: "idle" }));
      setDirtyTabs((prev) => ({ ...prev, [id]: false }));
      return true;
    },
    [cancelTimer, flush],
  );

  return {
    tabContent,
    setTabContent,
    dirtyTabs,
    saveStatus,
    autosaveEnabled,
    toggleAutosave,
    editorRefs,
    saveDocument,
    handleContentChange,
    markSaved,
    closeEditor,
    cancelTimer,
    hasChanges,
  };
}
