"use client";

import { createContext, useContext, useEffect, useState, useMemo, useRef, useCallback } from "react";

let isPageUnloading = false;
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    isPageUnloading = true;
    // Se o unload for abortado ou interceptado por soft-routing, recuperamos o estado em 2s
    setTimeout(() => {
      isPageUnloading = false;
    }, 2000);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const msg = (
      reason?.message ||
      reason?.error_description ||
      (typeof reason === "string" ? reason : "") ||
      ""
    ).toLowerCase();

    if (
      msg.includes("invalid refresh token") ||
      msg.includes("refresh token not found") ||
      msg.includes("refresh_token_not_found")
    ) {
      event.preventDefault();
      console.warn("[AuthProvider] Silenciado erro de refresh token expirado:", reason);
      try {
        window.sessionStorage.removeItem('crm-imob-session-v5');
        window.localStorage.removeItem('crm-imob-session-v4');
      } catch {}
      return;
    }

    // Intercepta e recupera automaticamente erros de chunk desatualizado do Next.js
    if (
      msg.includes("loading chunk") ||
      msg.includes("chunkloaderror") ||
      msg.includes("failed to fetch dynamically imported module")
    ) {
      event.preventDefault();
      console.warn("[AuthProvider] Chunk desatualizado detectado. Recarregando página para buscar versão mais recente...");
      const reloadKey = "last_chunk_reload_ts";
      const lastReload = Number(window.sessionStorage?.getItem(reloadKey) || 0);
      const now = Date.now();
      if (now - lastReload > 10000) {
        window.sessionStorage?.setItem(reloadKey, String(now));
        window.location.reload();
      }
      return;
    }

    // Intercepta e silencia erros transitórios de RSC payload fetch / fallback do roteador Next.js
    if (
      msg.includes("failed to fetch rsc payload") ||
      msg.includes("falling back to browser navigation") ||
      (msg.includes("failed to fetch") && (msg.includes("/login") || msg.includes("rsc") || isPageUnloading))
    ) {
      event.preventDefault();
      return;
    }

    // Intercepta e silencia rejeições de eventos DOM puros (ex: WebSockets do Supabase pausado, imagens, etc.)
    // que causam {"isTrusted": true} no coletor de erros do navegador
    if (
      reason instanceof Event ||
      (reason && typeof reason === "object" && ("isTrusted" in reason || !("message" in reason)))
    ) {
      event.preventDefault();
      return;
    }
  });

  window.addEventListener("error", (event) => {
    const error = event.error || event.message;
    const msg = (
      error?.message ||
      (typeof error === "string" ? error : "") ||
      ""
    ).toLowerCase();

    if (
      msg.includes("invalid refresh token") ||
      msg.includes("refresh token not found") ||
      msg.includes("refresh_token_not_found")
    ) {
      event.preventDefault();
      try {
        window.sessionStorage.removeItem('crm-imob-session-v5');
        window.localStorage.removeItem('crm-imob-session-v4');
      } catch {}
      return;
    }

    // Intercepta e silencia erros transitórios de RSC payload fetch / fallback do roteador Next.js
    if (
      msg.includes("failed to fetch rsc payload") ||
      msg.includes("falling back to browser navigation") ||
      (msg.includes("failed to fetch") && (msg.includes("/login") || msg.includes("rsc") || isPageUnloading))
    ) {
      event.preventDefault();
      return;
    }

    if (
      event.error instanceof Event ||
      (event.error && typeof event.error === "object" && "isTrusted" in event.error && !("message" in event.error))
    ) {
      event.preventDefault();
      console.warn("[AuthProvider] Silenciado erro de evento DOM não capturado:", event.error);
    }
  });
}

// Lock global para evitar chamadas de sincronização concorrentes
const globalActiveSyncPromises: Record<string, Promise<any>> = {};

import { useRouter, usePathname } from "next/navigation";
import { supabase, clearAuthSession } from "@/lib/supabase";
import { toast } from "sonner";
import { UserProfile, updateUserProfile, clearLocalCache } from "@/lib/db";
import { User } from "@supabase/supabase-js";
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME, PLATFORM_ADMIN_EMAIL, isPlatformAdmin } from "@/lib/constants";
import { recordAuditEvent } from "@/lib/audit";
import { safeJsonParse, safeGetItem, safeSetItem, safeRemoveItem } from "@/lib/safe-storage";
import { isPublicRoute, isCustomerFacingRoute } from "@/lib/routes";

interface AuthContextType {
  user: User | null;
  profile: UserProfile | null;
  loading: boolean;
  login: (email?: string, password?: string) => Promise<void>;
  register: (email: string, password: string, name: string, companyName?: string) => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  logout: () => Promise<void>;
  changeTenant: (tenantId: string) => Promise<void>;
  billingStatus?: 'regular' | 'aviso_sutil' | 'aviso_critico' | 'bloqueado';
  billingSuspensionDate?: string;
  dueDay?: number;
  diffDays?: number;
  tenantName?: string;
  isTenantBlocked?: boolean;
  refreshTenantBilling?: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  profile: null,
  loading: true,
  login: async () => {},
  register: async () => {},
  resetPassword: async () => {},
  logout: async () => {},
  changeTenant: async () => {},
  billingStatus: 'regular',
  billingSuspensionDate: '',
  dueDay: 10,
  diffDays: 0,
  tenantName: '',
  isTenantBlocked: false,
  refreshTenantBilling: async () => {},
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfileState] = useState<UserProfile | null>(null);
  const profileRef = useRef<UserProfile | null>(null);

  const setProfile = (p: UserProfile | null) => {
    profileRef.current = p;
    if (p && typeof window !== 'undefined') {
      try {
        // Garantir consistência absoluta entre o tenant ativamente selecionado e o perfil renderizado (escopo da sessão)
        const storedActiveTenant = sessionStorage.getItem(`active-tenant-id:${p.id}`);
        if (storedActiveTenant && p.tenantIds && p.tenantIds.includes(storedActiveTenant)) {
          console.log(`[setProfile] Priorizando tenantId ativo do sessionStorage para ${p.id}: ${storedActiveTenant}`);
          p.tenantId = storedActiveTenant;
        } else if (p.tenantId) {
          sessionStorage.setItem(`active-tenant-id:${p.id}`, p.tenantId);
        }

        sessionStorage.setItem(`local-profile:${p.id}`, JSON.stringify(p));
      } catch (e) {
        console.warn("Erro ao salvar cache de perfil local:", e);
      }
    }
    setProfileState(p);
  };
  const [loading, setLoading] = useState(true);
  const [isTenantBlocked, setIsTenantBlocked] = useState(false);
  const [blockedTenantName, setBlockedTenantName] = useState("");
  const [billingStatus, setBillingStatus] = useState<'regular' | 'aviso_sutil' | 'aviso_critico' | 'bloqueado'>('regular');
  const [billingSuspensionDate, setBillingSuspensionDate] = useState("");
  const [dueDay, setDueDay] = useState(10);
  const [diffDays, setDiffDays] = useState(0);
  const [tenantName, setTenantName] = useState("");
  const [hasDismissedCriticalAlert, setHasDismissedCriticalAlert] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const lastActivityTimeRef = useRef<number>(Date.now());
  const lastTenantCheckRef = useRef<number>(0);

  useEffect(() => {
    // Online/Offline status handling
    const handleOnline = () => {
      console.log("AuthProvider: App is online.");
      toast.success("Conexão restabelecida", { id: 'network-status' });
      // Force session refresh when coming back online
      supabase.auth.getSession().catch((e) => console.warn("getSession on online error:", e?.message));
    };

    const handleOffline = () => {
      console.warn("AuthProvider: App is offline.");
      toast.error("Sem conexão com a internet (verifique se está offline)", { id: 'network-status', duration: 4000 });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Safety timeout to prevent stuck loading state - reduced to 3.5s for snappy loading
    const timeout = setTimeout(() => {
      console.warn("AuthProvider: Safety timeout reached (3.5s). Forcing loading to false.");
      setLoading(false);
    }, 3500);

    // Initial session loading
    setLoading(true);
    const authInitializedRef = { current: false };

    const handleInitialSession = async (session: any) => {
      if (authInitializedRef.current) return;
      authInitializedRef.current = true;
      
      console.log("AuthProvider: Handling initial session", !!session);
      if (session) {
        setUser(session.user);
        await syncProfile(session.user);
      } else {
        setUser(null);
        setProfile(null);
      }
      setLoading(false);
      clearTimeout(timeout);
    };

    supabase.auth.getSession().then(({ data, error }: any) => {
      if (error) {
        console.warn("Initial auth getSession error:", error.message);
        const errStr = (error.message || '').toLowerCase();
        if (
          errStr.includes('invalid refresh token') ||
          errStr.includes('refresh token not found') ||
          errStr.includes('refresh_token_not_found')
        ) {
          clearAuthSession();
          supabase.auth.signOut({ scope: 'local' }).catch(() => {});
        }
      }
      handleInitialSession(data?.session || null);
    }).catch((err: any) => {
      console.warn("Initial auth getSession catch:", err?.message || err);
      clearAuthSession();
      handleInitialSession(null);
    });

    // Listen for auth changes
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      console.log(`AuthProvider: Event [${event}]`, !!session);
      
      if (event === 'SIGNED_OUT' || (event === 'USER_UPDATED' && !session)) {
        authInitializedRef.current = true;
        setUser(null);
        setProfile(null);
        setLoading(false);
        return;
      }

      if (event === 'INITIAL_SESSION') {
        await handleInitialSession(session);
        return;
      }

      if (session) {
        if (!authInitializedRef.current) {
          await handleInitialSession(session);
          return;
        }

        // Already initialized. Only sync again if user changed.
        const currentProfile = profileRef.current;
        if (!currentProfile || currentProfile.id !== session.user.id) {
          console.log(`[AuthProvider] User session changed/mismatched. Re-syncing for user ${session.user.id}`);
          setUser(session.user);
          await syncProfile(session.user);
        } else {
          setUser(session.user);
        }
        setLoading(false);
      }
    });

    // Validação suave de sessão do usuário a cada 60s
    const heartbeatInterval = setInterval(async () => {
      // Pula verificação se a aba estiver oculta para economizar requisições
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      // Pula heartbeat em páginas públicas (vitrine, ficha de imóvel ou telas de login)
      if (typeof window !== 'undefined' && isPublicRoute(window.location.pathname)) {
        return;
      }
      // Proactive session validation
      try {
        const { data, error } = await supabase.auth.getSession();
        if (error) {
          console.warn("AuthProvider: Heartbeat session error:", error.message);
          const errStr = (error.message || '').toLowerCase();
          if (
            errStr.includes('invalid refresh token') ||
            errStr.includes('refresh token not found') ||
            errStr.includes('refresh_token_not_found')
          ) {
            clearAuthSession();
            await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
            setUser(null);
            setProfile(null);
            return;
          }
        }

        const session = data?.session;
        
        // Se tínhamos um usuário mas agora a sessão sumiu
        if (user && !session) {
          console.warn("AuthProvider: Session lost during heartbeat. Logging out...");
          setUser(null);
          setProfile(null);
          return;
        }

        if (session) {
          console.log("AuthProvider: Session validated via heartbeat.");
        }
      } catch (err: any) {
        console.warn("AuthProvider: Heartbeat session validation error:", err?.message || err);
      }
    }, 60000); 

    // Handle global session expiry events from apiFetch
    const handleSessionExpired = () => {
      console.warn("AuthProvider: Session expired event received.");
      clearAuthSession();
      setUser(null);
      setProfile(null);
      toast.error("Sua sessão expirou. Por favor, faça login novamente.");
    };

    window.addEventListener('app-session-expired', handleSessionExpired);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('app-session-expired', handleSessionExpired);
      subscription.unsubscribe();
      clearInterval(heartbeatInterval);
      clearTimeout(timeout);
    };
  }, []);

  const checkTenantBlock = useCallback(async (force = false) => {
    if (
      !profile || 
      !profile.tenantId || 
      (typeof window !== 'undefined' && (isCustomerFacingRoute(window.location.pathname) || isPublicRoute(window.location.pathname) || isPageUnloading)) ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      setIsTenantBlocked(false);
      setBillingStatus('regular');
      setBillingSuspensionDate('');
      setDiffDays(0);
      return;
    }

    // Economia de Vercel Compute / Serverless Invocations:
    // Evita requisições repetitivas a cada troca de rota/clique se verificado nos últimos 5 minutos
    const now = Date.now();
    if (!force && now - lastTenantCheckRef.current < 300000) {
      return;
    }
    lastTenantCheckRef.current = now;
    
    try {
      const res = await fetch(`/api/tenants?id=${profile.tenantId}&t=${Date.now()}`, { 
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0'
        }
      });
      if (res.ok) {
        const text = await res.text();
        const tenantData = text ? safeJsonParse(text, null) : null;
        if (tenantData) {
          const status = (tenantData.billingStatus || 'regular') as 'regular' | 'aviso_sutil' | 'aviso_critico' | 'bloqueado';
          const days = tenantData.diffDays || 0;
          const due = tenantData.dueDay !== undefined ? tenantData.dueDay : 10;
          const tName = tenantData.name || "SalesScore";

          setBillingStatus(status);
          setDueDay(due);
          setDiffDays(days);
          setTenantName(tName);
          setBlockedTenantName(tName);

          if (status === 'regular') {
            setBillingSuspensionDate('');
            // Remove qualquer alerta pendente anterior
            toast.dismiss(`billing-alert-toast-${profile.tenantId}`);
          } else {
            setBillingSuspensionDate(tenantData.billingSuspensionDate || '');
          }

          // Emite notificação de alerta imediato caso haja pendência de faturamento
          if (status === 'bloqueado') {
            if (isPlatformAdmin(profile.email)) {
              toast.error(
                `Alerta Master: A empresa "${tName}" está com o faturamento BLOQUEADO (vencido no dia ${due} - D+${days}).`,
                { id: `billing-alert-toast-${profile.tenantId}`, duration: 8000 }
              );
            }
          } else if (status === 'aviso_critico') {
            toast.warning(
              `Alerta Financeiro: Fatura da empresa "${tName}" vencida no dia ${due}. Suspensão em ${tenantData.billingSuspensionDate}.`,
              { id: `billing-alert-toast-${profile.tenantId}`, duration: 8000 }
            );
          } else if (status === 'aviso_sutil') {
            toast.warning(
              `Aviso Financeiro: Fatura da empresa "${tName}" em aberto com vencimento recente no dia ${due}.`,
              { id: `billing-alert-toast-${profile.tenantId}`, duration: 6000 }
            );
          }

          // Platform admin never gets locked out of the CRM
          if (isPlatformAdmin(profile.email)) {
            setIsTenantBlocked(false);
            return;
          }

          if (tenantData.isBlocked || status === 'bloqueado') {
            setIsTenantBlocked(true);
            setBlockedTenantName(tName);
            return;
          } else {
            setIsTenantBlocked(false);
          }
        }
      }
    } catch (err: any) {
      if (typeof window !== 'undefined' && (isPageUnloading || window.closed || !navigator.onLine)) {
        return;
      }
      console.warn("[AuthProvider] Warning checking tenant block:", err?.message || err);
    }
  }, [profile]);

  useEffect(() => {
    // Verificação inicial suave ao carregar perfil
    checkTenantBlock();

    // Verificação em background a cada 10 minutos (em vez de 30s) para não esgotar cotas de Serverless do Vercel
    const intervalKey = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      checkTenantBlock();
    }, 600000);

    // Event listeners para sincronização instantânea em caso de eventos reais de pagamento/faturamento
    const handleCustomBillingEvent = () => {
      checkTenantBlock(true);
    };

    const handleStorage = (e: StorageEvent) => {
      if (e.key === 'saas-billing-timestamp') {
        checkTenantBlock(true);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkTenantBlock();
      }
    };

    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel('saas_billing_channel');
      bc.onmessage = () => {
        checkTenantBlock(true);
      };
    } catch {}

    window.addEventListener('saas-billing-updated', handleCustomBillingEvent);
    window.addEventListener('storage', handleStorage);
    window.addEventListener('focus', () => checkTenantBlock());
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(intervalKey);
      window.removeEventListener('saas-billing-updated', handleCustomBillingEvent);
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', () => checkTenantBlock());
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (bc) {
        try {
          bc.close();
        } catch {}
      }
    };
  }, [checkTenantBlock]);

  useEffect(() => {
    if (!user) {
      return;
    }

    // Reset activity time upon mount or user change
    lastActivityTimeRef.current = Date.now();

    const handleActivity = () => {
      lastActivityTimeRef.current = Date.now();
    };

    // Register active user events
    const events = ["mousedown", "mousemove", "keypress", "scroll", "touchstart", "click"];
    events.forEach(eventName => {
      window.addEventListener(eventName, handleActivity, { passive: true });
    });

    const intervalId = setInterval(() => {
      const isEnabled = localStorage.getItem("session_timeout_enabled") !== "false"; // default to true
      const minutes = Number(localStorage.getItem("session_timeout_minutes") || "15"); // default to 15 minutes as fallback
      const timeoutMs = minutes * 60 * 1000;

      const elapsed = Date.now() - lastActivityTimeRef.current;
      if (isEnabled && elapsed >= timeoutMs) {
        console.warn(`AuthProvider: Recurso de inatividade detectado por ${minutes} minutos. Desconectando...`);
        
        supabase.auth.signOut({ scope: 'local' }).catch(() => {}).finally(() => {
          clearAuthSession();
          setUser(null);
          setProfile(null);
          toast.warning(`Sua sessão expirou devido a ${minutes} minutos de inatividade. Por favor, entre novamente.`);
          window.location.replace("/login");
        });
      }
    }, 5000); // Check once every 5 seconds

    const handleSettingsUpdate = () => {
      lastActivityTimeRef.current = Date.now();
    };
    window.addEventListener("storage_timeout_updated", handleSettingsUpdate);

    return () => {
      events.forEach(eventName => {
        window.removeEventListener(eventName, handleActivity);
      });
      clearInterval(intervalId);
      window.removeEventListener("storage_timeout_updated", handleSettingsUpdate);
    };
  }, [user, router]);

  const syncProfile = async (user: User) => {
    // Evita chamadas concorrentes paralelas para o mesmo usuário
    if (globalActiveSyncPromises[user.id]) {
      return globalActiveSyncPromises[user.id];
    }

    // Ler o tenant escolhido no login/cadastro se houver (sessão atual)
    let chosenTenantId: string | null = null;
    if (typeof window !== "undefined") {
      chosenTenantId = sessionStorage.getItem("login-chosen-tenant-id");
    }

    // Definimos um perfil provisório/imediato como fallback de segurança
    let fallbackProfile: UserProfile = {
      id: user.id,
      displayName: user.user_metadata?.display_name || user.email?.split('@')[0] || "Usuário",
      email: user.email || "",
      photoURL: user.user_metadata?.avatar_url || "",
      role: isPlatformAdmin(user.email) ? 'Admin' : 'Membro',
      userType: 'funcionário',
      isAdmin: isPlatformAdmin(user.email),
      tenantId: chosenTenantId || user.user_metadata?.tenant_id || DEFAULT_TENANT_ID, // Default/selected tenant
      tenantIds: user.user_metadata?.tenant_ids || [chosenTenantId || user.user_metadata?.tenant_id || DEFAULT_TENANT_ID]
    };

    const cached = safeGetItem(`local-profile:${user.id}`, 'sessionStorage');
    const parsedCached = safeJsonParse<UserProfile>(cached);
    if (parsedCached && parsedCached.id === user.id) {
      fallbackProfile = parsedCached;
    }

    // Se o usuário selecionou uma imobiliária no login, force-a no fallback
    if (chosenTenantId) {
      fallbackProfile.tenantId = chosenTenantId;
      if (!fallbackProfile.tenantIds.includes(chosenTenantId)) {
        fallbackProfile.tenantIds = [chosenTenantId, ...fallbackProfile.tenantIds.filter(id => id !== DEFAULT_TENANT_ID)];
      }
    } else if (user.user_metadata?.tenant_id && fallbackProfile.tenantId === DEFAULT_TENANT_ID) {
      // Se o user_metadata do Supabase Auth tiver o tenant correto e o fallbackProfile estiver com o padrão de segurança, prioritize o metadata do GoTrue Auth
      fallbackProfile.tenantId = user.user_metadata.tenant_id;
      fallbackProfile.tenantIds = user.user_metadata.tenant_ids || [user.user_metadata.tenant_id];
    }

    // Configura o perfil de fallback imediatamente para liberar a UI de imediato e evitar bloqueios ou travamentos nas telas de carregamento
    setProfile(fallbackProfile);

    const performSync = async () => {
      if (typeof window !== "undefined" && isPageUnloading) return;
      // 1. Tentar primeiro via API Proxy (mais estável, roda server-side, passa imune a loops de RLS do cliente local)
      try {
        const { data } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
        const session = data?.session;
        const headers: Record<string, string> = {};
        if (session?.access_token) {
          headers['Authorization'] = `Bearer ${session.access_token}`;
        }

        // Se o usuário selecionou uma imobiliária no login, atualizamos via APIPATCH antes da leitura para gravação de paridade perfeita no DB
        if (chosenTenantId) {
          console.log(`[AuthProvider] Gravando imobiliária selecionada no login no banco de dados via API: ${chosenTenantId}`);
          await fetch(`/api/profiles?id=${user.id}`, {
            method: 'PATCH',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ tenant_id: chosenTenantId })
          });
        }

        const res = await fetch(`/api/profiles?id=${user.id}`, { headers });
        if (res.ok) {
          const text = await res.text();
          const apiProfile = text ? safeJsonParse(text, null) : null;
          if (apiProfile && apiProfile.id) {
            console.log("AuthProvider: Perfil carregado e sincronizado via API Server-Side.");
            
            // Se o usuário selecionou algo no login, priorize a dele
            if (chosenTenantId) {
              apiProfile.tenantId = chosenTenantId;
            } else {
              // Garantir que se o usuário já estava usando um tenant nesta sessão, mantenha-o com prioridade
              const storedActiveTenant = typeof window !== 'undefined' ? sessionStorage.getItem(`active-tenant-id:${user.id}`) : null;
              if (storedActiveTenant && (isPlatformAdmin(user.email) || !apiProfile.tenantIds?.length || apiProfile.tenantIds.includes(storedActiveTenant))) {
                console.log(`AuthProvider: Mantendo tenantId ativo da sessão: ${storedActiveTenant}`);
                apiProfile.tenantId = storedActiveTenant;
              } else if (!isPlatformAdmin(user.email) && apiProfile.tenantIds && apiProfile.tenantIds.length > 0) {
                // Se o tenant atual não estiver na lista de permitidos do usuário
                if (!apiProfile.tenantId || !apiProfile.tenantIds.includes(apiProfile.tenantId)) {
                  apiProfile.tenantId = apiProfile.tenantIds[0];
                }
              }
            }

            // Limpa o login-chosen-tenant-id de forma limpa após sucesso
            if (typeof window !== 'undefined') {
              sessionStorage.removeItem('login-chosen-tenant-id');
              if (apiProfile.tenantId) {
                sessionStorage.setItem(`active-tenant-id:${user.id}`, apiProfile.tenantId);
              }
              try {
                sessionStorage.setItem(`local-profile:${user.id}`, JSON.stringify(apiProfile));
              } catch {}
            }

            setProfile(apiProfile);
            return;
          }
        }
      } catch (apiErr) {
        console.warn("AuthProvider: Falha ao buscar perfil via API Server-side. Tentando Supabase Client...", apiErr);
      }

      // Fetch associated tenants via Client Supabase (sujeito às políticas RLS do cliente local)
      let tenantIds: string[] = [];
      try {
        const { data: assoc, error: assocError } = await supabase
          .from('profile_tenants')
          .select('tenant_id')
          .eq('profile_id', user.id);
        if (!assocError && assoc && assoc.length > 0) {
          tenantIds = assoc.map((a: any) => a.tenant_id);
        }
      } catch (e) {
        console.warn("Erro ao buscar profile_tenants no syncProfile:", e);
      }

      // Try client-side profiles query
      const { data: profileData, error: fetchError } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();

      if (fetchError) {
        console.warn("[AuthProvider] Erro ao consultar perfil via cliente Supabase:", fetchError.message);
      }

      const finalTenantIds = tenantIds.length > 0 
        ? tenantIds 
        : [profileData?.tenant_id || DEFAULT_TENANT_ID];

      if (profileData) {
        // Garantir que priorizamos o tenantId ativo do cache se aplicável
        const localCachedProfile = safeGetItem(`local-profile:${user.id}`, 'sessionStorage');
        const parsed = safeJsonParse<UserProfile>(localCachedProfile);
        let finalTenantId = profileData.tenant_id;
        if (parsed && parsed.id === user.id && parsed.tenantId && finalTenantId !== parsed.tenantId) {
          finalTenantId = parsed.tenantId;
        }

        setProfile({
          id: profileData.id,
          displayName: profileData.display_name,
          email: profileData.email,
          photoURL: profileData.photo_url,
          role: profileData.role,
          userType: profileData.user_type,
          isAdmin: profileData.is_admin,
          tenantId: finalTenantId || finalTenantIds[0],
          tenantIds: finalTenantIds,
          isActive: profileData.is_active !== false,
          inactiveReason: profileData.inactive_reason || undefined
        });
        return;
      }

      // Check if profile exists with this email (pre-registration)
      const { data: existingByEmail, error: emailError } = await supabase
        .from('profiles')
        .select('*')
        .eq('email', user.email?.toLowerCase())
        .maybeSingle();

      if (existingByEmail) {
        const oldId = existingByEmail.id;
        const newId = user.id;

        // Claim profile with different ID
        if (oldId !== newId) {
          console.log(`Transferring data from temp profile ${oldId} to new user ${newId}`);
          const { error: updateProfileError } = await supabase
            .from('profiles')
            .update({ id: newId, updated_at: new Date().toISOString() })
            .eq('id', oldId);

          if (!updateProfileError) {
             try {
                await Promise.all([
                  supabase.from('deals').update({ owner_id: newId }).eq('owner_id', oldId),
                  supabase.from('contacts').update({ owner_id: newId }).eq('owner_id', oldId),
                  supabase.from('companies').update({ owner_id: newId }).eq('owner_id', oldId),
                  supabase.from('properties').update({ owner_id: newId }).eq('owner_id', oldId),
                  supabase.from('activities').update({ owner_id: newId }).eq('owner_id', oldId),
                  supabase.from('profile_tenants').update({ profile_id: newId }).eq('profile_id', oldId),
                ]);
             } catch (transferErr) {
                console.error("Data transfer partial failure:", transferErr);
             }
          }
        }

        const localCachedProfile = safeGetItem(`local-profile:${user.id}`, 'sessionStorage');
        const parsed = safeJsonParse<UserProfile>(localCachedProfile);
        let finalTenantId = existingByEmail.tenant_id;
        if (parsed && parsed.id === user.id && parsed.tenantId && finalTenantId !== parsed.tenantId) {
          finalTenantId = parsed.tenantId;
        }

        const updatedTenantIds = tenantIds.length > 0 
          ? tenantIds 
          : [finalTenantId || DEFAULT_TENANT_ID];

        setProfile({
          id: newId,
          displayName: existingByEmail.display_name,
          email: existingByEmail.email,
          photoURL: existingByEmail.photo_url || user.user_metadata?.avatar_url,
          role: existingByEmail.role,
          userType: existingByEmail.user_type,
          isAdmin: existingByEmail.is_admin,
          tenantId: finalTenantId || updatedTenantIds[0],
          tenantIds: updatedTenantIds,
          isActive: existingByEmail.is_active !== false,
          inactiveReason: existingByEmail.inactive_reason || undefined
        });
        return;
      }

      // If no profile exists at all, check if user is allowed to create one (only platform admin can auto-create, any other must be pre-registered)
      if (!isPlatformAdmin(user.email)) {
        console.warn("[Guardião Silencioso] Bloqueio de auto-criação de perfil para usuário não autorizado:", user.email);
        toast.error("Acesso restrito. Este é um sistema privado. Por favor, entre em contato com o administrador para solicitar permissão.");
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
        clearAuthSession();
        setUser(null);
        setProfile(null);
        setLoading(false);
        return;
      }

      // If no profile exists at all, create a new one
      const newProfileInfo = {
        id: user.id,
        display_name: user.user_metadata?.display_name || user.email?.split('@')[0],
        email: user.email?.toLowerCase(),
        role: isPlatformAdmin(user.email) ? 'Admin' : 'Membro',
        user_type: 'funcionário',
        is_admin: isPlatformAdmin(user.email),
        tenant_id: chosenTenantId || user.user_metadata?.tenant_id || DEFAULT_TENANT_ID
      };

      const { data: createdData, error: createError } = await supabase
        .from('profiles')
        .insert([newProfileInfo])
        .select()
        .single();

      if (createError) {
        console.log("Profile create notice:", createError.message);
        const { data: finalCheck } = await supabase
          .from('profiles')
          .select('*')
          .eq('email', user.email?.toLowerCase())
          .maybeSingle();
          
        if (finalCheck) {
          setProfile({
            id: finalCheck.id,
            displayName: finalCheck.display_name || user.email?.split('@')[0],
            email: finalCheck.email,
            role: finalCheck.role,
            userType: finalCheck.user_type,
            isAdmin: finalCheck.is_admin,
            tenantId: finalCheck.tenant_id || tenantIds[0] || DEFAULT_TENANT_ID,
            tenantIds: tenantIds.length > 0 ? tenantIds : [finalCheck.tenant_id || DEFAULT_TENANT_ID]
          });
        } else {
          console.warn("AuthProvider: Criando perfil local temporário devido a falha no banco.");
          setProfile(fallbackProfile);
        }
      } else if (createdData) {
        setProfile({
          id: createdData.id,
          displayName: createdData.display_name,
          email: createdData.email,
          role: createdData.role,
          userType: createdData.user_type,
          isAdmin: createdData.is_admin,
          tenantId: createdData.tenant_id || tenantIds[0] || DEFAULT_TENANT_ID,
          tenantIds: tenantIds.length > 0 ? tenantIds : [createdData.tenant_id || DEFAULT_TENANT_ID]
        });
      } else {
        setProfile(fallbackProfile);
      }
    };

    // Executa a sincronização em segundo plano de forma resiliente, registrando a promessa no lock global
    const syncPromise = performSync()
      .catch((error: any) => {
        console.warn("[AuthProvider] Sincronização em segundo plano concluída com observação:", error?.message || error);
      })
      .finally(() => {
        setLoading(false);
        delete globalActiveSyncPromises[user.id];
      });

    globalActiveSyncPromises[user.id] = syncPromise;

    // Desativa o spinner de loading imediatamente, pois a UI já possui o perfil provisório/cacheado ativo
    setLoading(false);
  };

  const login = async (email?: string, password?: string) => {
    if (!email || !password) {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin
        }
      });
      if (error) throw error;
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanPassword = password ? password.trim() : '';

    // Parallelize Supabase signIn and Pre-registration check to cut login latency in half
    const authPromise = supabase.auth.signInWithPassword({
      email: cleanEmail,
      password: cleanPassword || password,
    });

    const preRegPromise = isPlatformAdmin(cleanEmail)
      ? Promise.resolve({ ok: true, preRegisteredUser: { id: 'admin' }, isDbUnavailable: false })
      : fetch(`/api/profiles?email=${encodeURIComponent(cleanEmail)}`)
          .then(async (response) => {
            if (response.ok) {
              const text = await response.text();
              const data = text ? safeJsonParse(text, null) : null;
              return { ok: !!data, preRegisteredUser: data, isDbUnavailable: false };
            }
            if (response.status === 503 || response.status >= 500) {
              return { ok: false, preRegisteredUser: null, isDbUnavailable: true };
            }
            return { ok: false, preRegisteredUser: null, isDbUnavailable: false };
          })
          .catch((err) => {
            console.warn("Erro ao validar pré-registro por API:", err);
            return { ok: false, preRegisteredUser: null, isDbUnavailable: true };
          });

    const [authResult, preRegResult] = await Promise.all([authPromise, preRegPromise]);

    if (authResult.error) {
      const error = authResult.error;
      const errMsg = (error.message || "").toLowerCase();
      if (errMsg.includes('rate limit')) {
        throw new Error("Limite de tentativas excedido. Por favor, aguarde alguns minutos.");
      }
      if (errMsg.includes('failed to fetch') || errMsg.includes('timeout') || errMsg.includes('503')) {
        throw new Error("Não foi possível conectar ao banco de dados Supabase. Verifique sua conexão com a internet ou se o projeto está ativo.");
      }
      if (errMsg.includes('invalid login credentials') || errMsg.includes('invalid grant') || errMsg.includes('invalid_credentials')) {
        throw new Error("E-mail ou senha incorretos. Verifique os dados ou utilize a recuperação rápida por palavra-chave.");
      }
      if (errMsg.includes('email not confirmed')) {
        throw new Error("E-mail ainda não confirmado. Solicite ao administrador da sua imobiliária ou redefina sua senha com a palavra-chave.");
      }
      throw new Error(error.message || "Erro ao efetuar login. Verifique suas credenciais.");
    }

    if (preRegResult.isDbUnavailable) {
      console.warn("[AuthProvider] DB validation returned unavailable during login. Allowing authenticated user.");
    } else if (preRegResult.preRegisteredUser && preRegResult.preRegisteredUser.isActive === false && !isPlatformAdmin(cleanEmail)) {
      await supabase.auth.signOut({ scope: 'local' });
      clearAuthSession();
      const reasonStr = preRegResult.preRegisteredUser.inactiveReason 
        ? ` (Motivo: "${preRegResult.preRegisteredUser.inactiveReason}")` 
        : "";
      throw new Error(`Acesso inativado: Seu usuário foi temporariamente inativado pela administração da imobiliária.${reasonStr} Entre em contato com seu gestor.`);
    } else if (!preRegResult.ok && !authResult.data?.user) {
      // Revert session if not pre-registered and no valid user
      await supabase.auth.signOut({ scope: 'local' });
      throw new Error("Acesso restrito. Apenas contas previamente autorizadas ou registradas pela administração possuem permissão para efetuar login.");
    }

    const authData = authResult.data;
    const authUser = authData?.user;
    const authSession = authData?.session;
    const token = authSession?.access_token;
    const userId = authUser?.id || (preRegResult.preRegisteredUser?.id !== 'admin' ? preRegResult.preRegisteredUser?.id : undefined);
    const tenantId = authUser?.user_metadata?.tenant_id || preRegResult.preRegisteredUser?.tenant_id;
    const userName = authUser?.user_metadata?.display_name || preRegResult.preRegisteredUser?.display_name || cleanEmail.split('@')[0];

    // Ensure session is stored in safeStorage immediately so subsequent client calls have it
    if (authSession) {
      try {
        sessionStorage.setItem('crm-imob-session-v5', JSON.stringify(authSession));
        sessionStorage.setItem('last_login_audit_timestamp', String(Date.now()));
      } catch {}
    }

    // Record login audit event asynchronously in the background so it doesn't delay user entry
    recordAuditEvent({
      action: 'LOGIN_SUCCESS',
      title: 'Autenticação no Sistema',
      content: `Usuário efetuou login com sucesso: ${cleanEmail}`,
      severity: 'info',
      category: 'auth',
      userId,
      userName,
      userEmail: cleanEmail,
      tenantId,
      token
    }).catch((auditErr) => {
      console.warn("[AuthProvider] Falha ao registrar log de login:", auditErr);
    });
  };

  const resolveOrCreateTenant = async (email: string, companyName: string): Promise<string> => {
    const cleanEmail = email.trim().toLowerCase();
    const domain = cleanEmail.split("@")[1];
    if (!domain) return DEFAULT_TENANT_ID;

    const genericDomains = [
      "gmail.com", "hotmail.com", "yahoo.com", "outlook.com", "live.com", 
      "icloud.com", "aol.com", "zoho.com", "protonmail.com", "yandex.com", 
      "globomail.com", "bol.com.br", "uol.com.br", "terra.com.br", "ig.com.br"
    ];
    const isGeneric = genericDomains.includes(domain);

    let targetSlug = "";
    let targetName = companyName.trim();

    if (!isGeneric) {
      targetSlug = domain.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      if (!targetName) {
        const domainName = domain.split(".")[0];
        targetName = domainName.charAt(0).toUpperCase() + domainName.slice(1);
      }
    } else {
      if (!targetName) {
        return DEFAULT_TENANT_ID;
      }
      targetSlug = targetName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)+/g, '');
    }

    try {
      const res = await fetch(`/api/tenants`);
      if (res.ok) {
        const text = await res.text();
        const allTenants = text ? safeJsonParse(text, []) : [];
        if (Array.isArray(allTenants)) {
          const matchBySlug = allTenants.find((t: any) => t.slug === targetSlug);
          if (matchBySlug) return matchBySlug.id;

          const matchByName = allTenants.find((t: any) => t.name.toLowerCase() === targetName.toLowerCase());
          if (matchByName) return matchByName.id;
        }
      }

      console.log(`[resolveOrCreateTenant] Creating new tenant: ${targetName} (${targetSlug})`);
      const createRes = await fetch("/api/tenants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: targetName, slug: targetSlug })
      });

      if (createRes.ok) {
        const text = await createRes.text();
        const newTenant = text ? safeJsonParse(text, null) : null;
        if (newTenant && newTenant.id) return newTenant.id;
      }
    } catch (err) {
      console.error("[resolveOrCreateTenant] Error resolving/creating tenant:", err);
    }

    return DEFAULT_TENANT_ID;
  };

  const register = async (email: string, password: string, name: string, companyName?: string) => {
    const cleanEmail = email.trim().toLowerCase();
    if (!isPlatformAdmin(cleanEmail)) {
      throw new Error(`Cadastro público suspenso. Apenas o e-mail administrativo principal (${PLATFORM_ADMIN_EMAIL}) possui permissão para registrar novas contas.`);
    }
    if (password.length < 6) {
      throw new Error("A senha deve ter pelo menos 6 caracteres.");
    }

    let resolvedTenantId = DEFAULT_TENANT_ID;
    try {
      resolvedTenantId = await resolveOrCreateTenant(cleanEmail, companyName || "");
    } catch (err) {
      console.error("[AuthProvider] Failed resolving tenant during register:", err);
    }

    if (typeof window !== "undefined") {
      sessionStorage.setItem("login-chosen-tenant-id", resolvedTenantId);
    }

    const { error, data } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: { 
        data: { 
          display_name: name,
          tenant_id: resolvedTenantId,
          tenant_ids: [resolvedTenantId]
        } 
      }
    });
    if (error) throw error;
    if (data.user && !data.session) {
      toast.info("Verifique seu e-mail para confirmar a conta.");
    }
  };

  const resetPassword = async (email: string) => {
    const redirectUrl = typeof window !== 'undefined' ? `${window.location.origin}/reset-password` : "";
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: redirectUrl });
    if (error) throw error;
    toast.success("Link de recuperação enviado.");
  };

  const logout = async () => {
    try {
      if (profile) {
        recordAuditEvent({
          action: 'LOGOUT',
          title: 'Encerramento de Sessão',
          content: `Usuário ${profile.displayName || profile.email} encerrou a sessão.`,
          severity: 'info',
          category: 'auth',
          userId: profile.id,
          userName: profile.displayName || profile.email,
          userEmail: profile.email,
          tenantId: profile.tenantId
        });
      }
      await supabase.auth.signOut({ scope: 'local' });
    } catch (e) {
      console.warn("Erro ao deslogar:", e);
    } finally {
      clearAuthSession();
      clearLocalCache();
      if (typeof window !== "undefined") {
        try { sessionStorage.clear(); } catch {}
      }
      setUser(null);
      setProfile(null);
    }
  };

  const changeTenant = async (tenantId: string) => {
    if (!profile) return;
    setLoading(true);
    try {
      recordAuditEvent({
        action: 'TENANT_SWITCH',
        title: 'Troca de Imobiliária Ativa',
        content: `Usuário ${profile.displayName || profile.email} alternou para a imobiliária ID: ${tenantId}.`,
        severity: 'medium',
        category: 'auth',
        userId: profile.id,
        userName: profile.displayName || profile.email,
        userEmail: profile.email,
        tenantId
      });

      // 0. Registrar imobiliária ativa síncronamente no sessionStorage para blindar a seleção contra concorrência
      if (typeof window !== "undefined") {
        sessionStorage.setItem(`active-tenant-id:${profile.id}`, tenantId);
      }

      // 1. Sincroniza e atualiza no banco de dados através da função updateUserProfile que faz o PATCH correto com skipResync=true
      await updateUserProfile(profile.id, { tenantId }, true);
      
      // 2. Limpa o cache in-memory local para evitar vazamento de dados antigos de outros inquilinos
      clearLocalCache();
      
      // 3. Se estiver na página de login, realiza uma transição de estado limpa SEM hard reload,
      // pois não há outros componentes de dashboard na tela que gerariam erros de fetch abortados.
      // Isso evita acionar o isPageUnloading via beforeunload, que travaria os fetches da barra lateral.
      if (typeof window !== "undefined" && window.location.pathname === "/login") {
        setProfile({ ...profile, tenantId });
        setLoading(false);
        return;
      }

      // 4. Redireciona/recarrega para limpar todos os estados das páginas de forma 100% segura.
      // Evitamos chamar setProfile(updatedProfile) aqui para evitar que outros componentes em renderização 
      // disparem novas requisições HTTP em segundo plano que seriam imediatamente abortadas no redirecionamento 
      // do navegador, resultando em "Failed to fetch" nos toasts.
      if (typeof window !== "undefined") {
        window.location.href = "/";
        return;
      }
    } catch (err: any) {
      console.error("Erro ao alternar tenant:", err);
      toast.error("Erro ao alternar de imobiliária.");
      setLoading(false);
      throw err;
    }
  };

  const contextValue = useMemo(() => ({
    user,
    profile,
    loading,
    login,
    register,
    resetPassword,
    logout,
    changeTenant,
    billingStatus,
    billingSuspensionDate,
    dueDay,
    diffDays,
    tenantName,
    isTenantBlocked,
    refreshTenantBilling: checkTenantBlock
  }), [user, profile, loading, billingStatus, billingSuspensionDate, dueDay, diffDays, tenantName, isTenantBlocked, checkTenantBlock]);

  const isPublicPath = isPublicRoute(pathname);

  const isUserInactive = profile?.isActive === false && !isPlatformAdmin(profile?.email);

  if (isUserInactive && !isPublicPath) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 selection:bg-rose-500 selection:text-white">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(244,63,94,0.06),transparent_45%)] pointer-events-none" />
          <div className="absolute inset-x-0 bottom-0 h-96 bg-[radial-gradient(circle_at_bottom_left,rgba(99,102,241,0.04),transparent_50%)] pointer-events-none" />
          
          <div className="w-full max-w-lg bg-slate-900/70 border border-rose-500/25 backdrop-blur-xl rounded-3xl p-8 md:p-10 shadow-2xl shadow-rose-950/20 relative z-10 text-center">
            {/* User Lock Icon with Glowing Effect */}
            <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-br from-rose-500/15 to-orange-500/5 text-rose-500 flex items-center justify-center border border-rose-500/25 shadow-lg shadow-rose-950/30 mb-7 relative">
              <div className="absolute inset-0 bg-rose-500/10 blur-xl rounded-full" />
              <svg className="w-8 h-8 relative z-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
              </svg>
            </div>

            {/* Status Information */}
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest bg-rose-500/10 text-rose-400 border border-rose-500/20 mb-4 font-mono">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
              Acesso Inativado
            </span>

            <h1 className="text-2xl font-extrabold tracking-tight text-slate-100 sm:text-3xl font-sans mb-2">
              Conta Temporariamente Inativa
            </h1>

            <p className="text-sm font-semibold text-rose-400 mb-4">
              {profile?.displayName || profile?.email}
            </p>
            
            <p className="text-xs sm:text-sm text-slate-400 leading-relaxed max-w-md mx-auto mb-6">
              O seu acesso ao sistema de CRM foi suspenso temporariamente pela administração da imobiliária.
            </p>

            {/* Reason card if provided */}
            {profile?.inactiveReason && (
              <div className="mb-6 p-3.5 bg-rose-950/30 border border-rose-500/25 rounded-2xl text-left">
                <span className="text-[10px] font-bold text-rose-400 uppercase tracking-wider block mb-1">
                  Motivo registrado pela gestão:
                </span>
                <p className="text-xs text-slate-200 italic font-medium">
                  &ldquo;{profile.inactiveReason}&rdquo;
                </p>
              </div>
            )}

            <div className="p-3 bg-slate-800/40 border border-slate-800 rounded-xl text-left mb-6">
              <p className="text-[11px] text-slate-400 leading-relaxed">
                🛡️ <strong className="text-slate-200">Seus dados continuam preservados:</strong> Todos os seus negócios, contatos e imóveis permanecem salvos em segurança no CRM. Para solicitar a reativação do seu acesso, entre em contato com o gestor ou administrador da sua imobiliária.
              </p>
            </div>

            <div className="space-y-3 max-w-sm mx-auto">
              {/* Multi-tenant switching list */}
              {profile?.tenantIds && profile.tenantIds.length > 1 && (
                <div className="pt-2 border-t border-slate-800/60 mb-2 text-left">
                  <p className="text-[10px] font-black uppercase text-slate-500 tracking-wider mb-2 text-center">
                    Acessar outra imobiliária:
                  </p>
                  <div className="space-y-2">
                    {profile.tenantIds
                      .filter(tid => tid !== profile.tenantId)
                      .map(tid => (
                        <button
                          key={tid}
                          onClick={() => changeTenant(tid)}
                          className="w-full py-2.5 px-3.5 bg-slate-800/40 hover:bg-slate-800 border border-slate-800 rounded-xl text-xs text-slate-300 hover:text-white transition-all text-left truncate flex justify-between items-center cursor-pointer"
                        >
                          <span>Alternar imobiliária</span>
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                          </svg>
                        </button>
                      ))}
                  </div>
                </div>
              )}

              <button
                onClick={logout}
                className="w-full flex items-center justify-center gap-2 bg-slate-800 hover:bg-slate-700/80 text-slate-300 hover:text-white font-medium py-3 px-4 rounded-xl border border-slate-800 active:scale-[0.98] transition-all text-sm cursor-pointer"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                </svg>
                Sair da Conta
              </button>
            </div>
            
            <p className="text-[9px] text-slate-600 font-mono tracking-widest uppercase mt-8 pointer-events-none select-none">
              SalesScore User Security Guard
            </p>
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  if (isTenantBlocked && !isPublicPath) {
    return (
      <AuthContext.Provider value={contextValue}>
        <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 selection:bg-rose-500 selection:text-white">
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(244,63,94,0.06),transparent_45%)] pointer-events-none" />
          <div className="absolute inset-x-0 bottom-0 h-96 bg-[radial-gradient(circle_at_bottom_left,rgba(99,102,241,0.04),transparent_50%)] pointer-events-none" />
          
          <div className="w-full max-w-lg bg-slate-900/60 border border-slate-800/80 backdrop-blur-xl rounded-3xl p-8 md:p-10 shadow-2xl shadow-rose-950/20 relative z-10 text-center">
            {/* Elegant Shield Lock Icon with Glowing Effect */}
            <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-br from-rose-500/10 to-pink-500/5 text-rose-500 flex items-center justify-center border border-rose-500/20 shadow-lg shadow-rose-950/30 mb-8 relative">
              <div className="absolute inset-0 bg-rose-500/10 blur-xl rounded-full" />
              <svg className="w-8 h-8 relative z-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
            </div>

            {/* Status Information */}
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest bg-rose-500/10 text-rose-400 border border-rose-500/20 mb-4 font-mono">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
              Acesso Suspenso
            </span>

            <h1 className="text-2xl font-extrabold tracking-tight text-slate-100 sm:text-3xl font-sans mb-3">
              {blockedTenantName}
            </h1>
            
            <p className="text-sm text-slate-400 leading-relaxed max-w-md mx-auto mb-8">
              O acesso de sua imobiliária aos recursos de CRM da <strong className="text-rose-400 font-bold">SalesScore</strong> foi suspenso temporariamente por pendências de faturamento.
            </p>

            <div className="space-y-4 max-w-sm mx-auto">
              <a
                href={`mailto:${PLATFORM_ADMIN_EMAIL}?subject=Ativacao%20de%20Acesso%20-%20Imobiliaria%20${encodeURIComponent(blockedTenantName)}`}
                className="w-full flex items-center justify-center gap-2 bg-rose-600 hover:bg-rose-500 text-white font-bold py-3 px-4 rounded-xl shadow-lg shadow-rose-500/20 active:scale-[0.98] transition-all text-sm"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                </svg>
                Contatar Suporte Financeiro
              </a>

              {/* Multi-tenant switching list */}
              {profile?.tenantIds && profile.tenantIds.length > 1 && (
                <div className="pt-2 border-t border-slate-800/60 mt-4 text-left">
                  <p className="text-[10px] font-black uppercase text-slate-500 tracking-wider mb-2 text-center">
                    Alternar para outra imobiliária:
                  </p>
                  <div className="space-y-2">
                    {profile.tenantIds
                      .filter(tid => tid !== profile.tenantId)
                      .map(tid => (
                        <button
                          key={tid}
                          onClick={() => changeTenant(tid)}
                          className="w-full py-2.5 px-3.5 bg-slate-800/40 hover:bg-slate-800 border border-slate-800 rounded-xl text-xs text-slate-300 hover:text-white transition-all text-left truncate flex justify-between items-center"
                        >
                          <span>Acessar outra imobiliária</span>
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                          </svg>
                        </button>
                      ))}
                  </div>
                </div>
              )}

              <button
                onClick={logout}
                className="w-full flex items-center justify-center gap-2 bg-slate-800 hover:bg-slate-700/80 text-slate-300 hover:text-white font-medium py-3 px-4 rounded-xl border border-slate-800 active:scale-[0.98] transition-all text-sm"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                </svg>
                Sair da Conta
              </button>
            </div>
            
            <p className="text-[9px] text-slate-600 font-mono tracking-widest uppercase mt-8 pointer-events-none select-none">
              SalesScore Billing Protection v1.2
            </p>
          </div>
        </div>
      </AuthContext.Provider>
    );
  }

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
      {/* Alerta Modal Especial para Administrador Master acessando empresa com faturamento bloqueado */}
      {billingStatus === 'bloqueado' && isPlatformAdmin(profile?.email) && !hasDismissedCriticalAlert && !isPublicPath && (
        <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-md z-[99999] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-rose-500/30 rounded-3xl p-6 md:p-8 shadow-2xl shadow-rose-950/20 text-center animate-in fade-in zoom-in-95 duration-200">
            <div className="mx-auto w-12 h-12 rounded-xl bg-rose-500/10 text-rose-500 flex items-center justify-center border border-rose-500/20 mb-6 shadow-md shadow-rose-950/10">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>

            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[9px] font-black uppercase tracking-wider bg-rose-500/10 text-rose-400 border border-rose-500/20 mb-4 font-mono">
              <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
              Alerta Master • Acesso Bloqueado (D+{diffDays || 8})
            </span>

            <h2 className="text-lg font-black text-slate-100 tracking-tight">
              Empresa com Faturamento Bloqueado
            </h2>

            <p className="text-xs text-slate-400 mt-2.5 leading-relaxed">
              A empresa <strong className="text-white font-bold">&quot;{tenantName || blockedTenantName || 'SalesScore'}&quot;</strong> está com a fatura vencida desde o dia <strong>{dueDay || 10}</strong> ({diffDays || 8} dias de atraso).
              <br />
              <span className="block mt-2 font-bold text-rose-400">
                Os usuários e corretores comuns desta imobiliária estão com a tela de bloqueio ativa. Seu acesso Master foi mantido para você auditar o sistema ou regularizar os pagamentos.
              </span>
            </p>

            <div className="mt-8 space-y-3">
              <button
                onClick={() => {
                  setHasDismissedCriticalAlert(true);
                  router.push('/admin/billing');
                }}
                className="w-full bg-rose-600 hover:bg-rose-500 text-white font-bold py-3 px-4 rounded-xl shadow-lg shadow-rose-500/15 active:scale-[0.98] transition-all text-xs cursor-pointer"
              >
                Abrir Painel de Cobrança SaaS
              </button>

              <button
                onClick={() => setHasDismissedCriticalAlert(true)}
                className="w-full bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold py-2.5 px-4 rounded-xl active:scale-[0.98] transition-all text-xs cursor-pointer"
              >
                Ciente, continuar navegação administrativa
              </button>
            </div>
            
            <p className="text-[9px] text-slate-600 font-mono tracking-widest uppercase mt-6">
              SalesScore Billing Protection System
            </p>
          </div>
        </div>
      )}

      {/* Alerta Modal para Aviso Crítico */}
      {billingStatus === 'aviso_critico' && !hasDismissedCriticalAlert && !isPublicPath && (
        <div className="fixed inset-0 bg-slate-950/85 backdrop-blur-md z-[99999] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-slate-900 border border-amber-500/30 rounded-3xl p-6 md:p-8 shadow-2xl shadow-amber-950/20 text-center animate-in fade-in zoom-in-95 duration-200">
            {/* Alert Circle Icon */}
            <div className="mx-auto w-12 h-12 rounded-xl bg-amber-500/10 text-amber-500 flex items-center justify-center border border-amber-500/20 mb-6 shadow-md shadow-amber-950/10">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>

            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[9px] font-black uppercase tracking-wider bg-amber-500/10 text-amber-400 border border-amber-500/20 mb-4 font-mono">
              Aviso Importante
            </span>

            <h2 className="text-lg font-black text-slate-100 tracking-tight">Vencimento em Aberto</h2>

            <p className="text-xs text-slate-400 mt-2.5 leading-relaxed">
              Identificamos um atraso no pagamento da sua assinatura.
              <br />
              <span className="block mt-2 font-bold text-amber-400">
                Aviso: A suspensão total do serviço está agendada para ocorrer às {billingSuspensionDate}.
              </span>
            </p>

            <div className="mt-8 space-y-3">
              <button
                onClick={() => setHasDismissedCriticalAlert(true)}
                className="w-full bg-amber-600 hover:bg-amber-500 text-white font-bold py-3 px-4 rounded-xl shadow-lg shadow-amber-500/15 active:scale-[0.98] transition-all text-xs cursor-pointer"
              >
                Ciente, acessar o sistema temporariamente
              </button>

              <a
                href={`mailto:${PLATFORM_ADMIN_EMAIL}?subject=Segunda%20Via%20CRM%20SalesScore`}
                className="block text-[11px] text-amber-400 hover:text-amber-300 font-bold transition-colors uppercase tracking-wider py-1"
              >
                Solicitar link do Boleto / PIX
              </a>
            </div>
            
            <p className="text-[9px] text-slate-600 font-mono tracking-widest uppercase mt-6">
              SalesScore Billing Protection System
            </p>
          </div>
        </div>
      )}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
