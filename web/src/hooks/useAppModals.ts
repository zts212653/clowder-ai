import { useCallback, useRef, useState } from "react";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import type { SettingsTab } from "../components/SettingsModal";
import type { Approval, ProviderFocus } from "../lib/api";
import type { FeedbackDraft } from "../lib/feedback";

export function useAppModals() {
  const [quotaTarget, setQuotaTarget] = useState<string>();
  const [settingsProvider, setSettingsProvider] = useState<ProviderFocus>();
  const [settingsOpen, setSettingsOpen] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("settings") === "appearance",
  );
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [settingsFocusAdapter, setSettingsFocusAdapter] = useState<string>();
  const [settingsPluginId, setSettingsPluginId] = useState<string>();
  const [settingsMemberId, setSettingsMemberId] = useState<string>();
  const [settingsMemberDetailTab, setSettingsMemberDetailTab] = useState<"config" | "profile">();
  const [settingsFocusMemberAdd, setSettingsFocusMemberAdd] = useState(false);
  const [settingsMemberOpenTemplates, setSettingsMemberOpenTemplates] = useState(false);
  const [settingsFeedbackPrefill, setSettingsFeedbackPrefill] = useState<FeedbackDraft | null>(null);
  const [loginRequest, setLoginRequest] = useState<HarnessLoginRequest | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<string | null>(null);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const sidebarQueryRef = useRef("");
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchOpen;
  const [evolutionDetail, setEvolutionDetail] = useState<Approval | null>(null);

  const openPreviewPlugins = useCallback((fileName: string) => {
    setSettingsPluginId(/\.(docx|pptx|xlsx)$/i.test(fileName) ? "genoffice" : undefined);
    setSettingsInitialTab("plugins");
    setSettingsOpen(true);
  }, []);

  const openMemberSettings = useCallback((id?: string, detailTab?: "config" | "profile") => {
    setSettingsMemberId(id);
    setSettingsMemberDetailTab(detailTab);
    setSettingsFocusAdapter(undefined);
    setSettingsInitialTab("members");
    setSettingsFocusMemberAdd(!id);
    setSettingsMemberOpenTemplates(false);
    setSettingsOpen(true);
  }, []);

  const openMemberTemplates = useCallback((id?: string) => {
    setSettingsMemberId(id);
    setSettingsMemberDetailTab(undefined);
    setSettingsFocusAdapter(undefined);
    setSettingsInitialTab("members");
    setSettingsFocusMemberAdd(false);
    setSettingsMemberOpenTemplates(true);
    setSettingsOpen(true);
  }, []);

  const openFeedbackWithPrefill = useCallback((draft: FeedbackDraft) => {
    setSettingsFocusMemberAdd(false);
    setSettingsMemberOpenTemplates(false);
    setSettingsMemberId(undefined);
    setSettingsProvider(undefined);
    setSettingsFocusAdapter(undefined);
    setSettingsFeedbackPrefill(draft);
    setSettingsInitialTab("feedback");
    setSettingsOpen(true);
  }, []);

  const clearFeedbackPrefill = useCallback(() => {
    setSettingsFeedbackPrefill(null);
  }, []);

  const openSettingsTab = useCallback((tab: SettingsTab, focusAdapter?: string) => {
    setSettingsFocusMemberAdd(false);
    setSettingsMemberOpenTemplates(false);
    setSettingsMemberId(undefined);
    setSettingsProvider(undefined);
    setSettingsFocusAdapter(focusAdapter);
    setSettingsFeedbackPrefill(null);
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsProvider(undefined);
    setSettingsFocusAdapter(undefined);
    setSettingsMemberId(undefined);
    setSettingsMemberDetailTab(undefined);
    setSettingsFocusMemberAdd(false);
    setSettingsMemberOpenTemplates(false);
    setSettingsFeedbackPrefill(null);
  }, []);

  const clearQuotaTarget = useCallback(() => {
    setQuotaTarget(undefined);
  }, []);

  const setSidebarQuery = useCallback((q: string) => {
    sidebarQueryRef.current = q;
  }, []);

  const openSearch = useCallback((q?: string) => {
    setSearchInitialQuery((q ?? sidebarQueryRef.current).trim());
    setSearchOpen(true);
  }, []);

  const toggleSearch = useCallback(() => {
    if (searchOpenRef.current) {
      setSearchOpen(false);
      return;
    }
    setSearchInitialQuery(sidebarQueryRef.current.trim());
    setSearchOpen(true);
  }, []);

  return {
    quotaTarget,
    setQuotaTarget,
    clearQuotaTarget,
    settingsProvider,
    setSettingsProvider,
    settingsOpen,
    setSettingsOpen,
    settingsInitialTab,
    setSettingsInitialTab,
    settingsFocusAdapter,
    setSettingsFocusAdapter,
    settingsPluginId,
    setSettingsPluginId,
    settingsMemberId,
    setSettingsMemberId,
    settingsMemberDetailTab,
    settingsFocusMemberAdd,
    setSettingsFocusMemberAdd,
    settingsMemberOpenTemplates,
    setSettingsMemberOpenTemplates,
    settingsFeedbackPrefill,
    openFeedbackWithPrefill,
    clearFeedbackPrefill,
    loginRequest,
    setLoginRequest,
    searchOpen,
    setSearchOpen,
    searchTarget,
    setSearchTarget,
    searchInitialQuery,
    setSearchInitialQuery,
    evolutionDetail,
    setEvolutionDetail,
    openPreviewPlugins,
    openMemberSettings,
    openMemberTemplates,
    openSettingsTab,
    closeSettings,
    setSidebarQuery,
    openSearch,
    toggleSearch,
  };
}
