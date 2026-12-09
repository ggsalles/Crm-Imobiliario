import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { DEFAULT_TENANT_ID, DEFAULT_TENANT_NAME, PLATFORM_ADMIN_EMAIL } from '@/lib/constants';
import { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } from '@/lib/supabase-config';

export const dynamic = 'force-dynamic';

const supabaseUrl = SUPABASE_URL;
const supabaseAnonKey = SUPABASE_ANON_KEY;
const supabaseServiceKey = SUPABASE_SERVICE_ROLE_KEY;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVED_CONFIG_TENANT_ID = '99999999-9999-9999-9999-999999999999';

function getAdminClient() {
  if (supabaseServiceKey) {
    return createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false }
    });
  }
  return createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false }
  });
}

/**
 * Verificação criptográfica real do JWT no Supabase Auth.
 * Nunca confia em headers customizados (x-user-email) para operações destrutivas.
 */
async function verifyMasterAdminStrict(req: NextRequest): Promise<{ authorized: boolean; email?: string; userId?: string }> {
  const authHeader = req.headers.get('Authorization');
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  if (!token) {
    return { authorized: false };
  }

  try {
    const verifyClient = createClient(supabaseUrl, supabaseServiceKey || supabaseAnonKey, {
      auth: { persistSession: false }
    });
    const { data, error } = await verifyClient.auth.getUser(token);
    if (error || !data?.user?.email) {
      return { authorized: false };
    }

    const email = data.user.email.trim().toLowerCase();
    if (email !== PLATFORM_ADMIN_EMAIL.toLowerCase()) {
      return { authorized: false, email, userId: data.user.id };
    }

    return { authorized: true, email, userId: data.user.id };
  } catch {
    return { authorized: false };
  }
}

function normalizeLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function validateTenantId(tenantId: string | null | undefined): string | null {
  if (!tenantId || typeof tenantId !== 'string') return null;
  const trimmed = tenantId.trim();
  if (!UUID_REGEX.test(trimmed)) return null;
  if (trimmed === RESERVED_CONFIG_TENANT_ID) return null;
  return trimmed;
}

async function resolveTenantName(supabase: any, tenantId: string): Promise<string | null> {
  if (tenantId === DEFAULT_TENANT_ID) {
    return DEFAULT_TENANT_NAME;
  }
  const { data, error } = await supabase
    .from('tenants')
    .select('id, name')
    .eq('id', tenantId)
    .maybeSingle();

  if (error || !data) return null;
  return data.name || null;
}

/**
 * Busca todos os IDs de imóveis de um único tenant em páginas (evita limite de 1000 do PostgREST).
 */
async function fetchAllTenantPropertyIds(supabase: any, tenantId: string): Promise<string[]> {
  const ids: string[] = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from('properties')
      .select('id')
      .eq('tenant_id', tenantId)
      .range(offset, offset + pageSize - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    for (const row of data) {
      if (row.id) ids.push(row.id);
    }

    if (data.length < pageSize) break;
    offset += pageSize;
  }

  return ids;
}

/**
 * Identifica membros vinculados exclusivamente ou parcialmente ao tenant alvo,
 * sempre preservando o Master Admin e Administradores.
 */
async function findTargetTenantMembers(supabase: any, tenantId: string) {
  const [{ data: directProfiles, error: directErr }, { data: assocRows, error: assocErr }] = await Promise.all([
    supabase
      .from('profiles')
      .select('id, email, role, is_admin, tenant_id')
      .eq('tenant_id', tenantId),
    supabase
      .from('profile_tenants')
      .select('profile_id')
      .eq('tenant_id', tenantId)
  ]);

  if (directErr) throw directErr;

  const candidateIds = new Set<string>();
  const profileMap = new Map<string, any>();

  for (const p of directProfiles || []) {
    candidateIds.add(p.id);
    profileMap.set(p.id, p);
  }

  const extraIds: string[] = [];
  if (!assocErr && assocRows) {
    for (const a of assocRows) {
      if (a.profile_id && !candidateIds.has(a.profile_id)) {
        candidateIds.add(a.profile_id);
        extraIds.push(a.profile_id);
      }
    }
  }

  if (extraIds.length > 0) {
    const { data: extraProfiles } = await supabase
      .from('profiles')
      .select('id, email, role, is_admin, tenant_id')
      .in('id', extraIds);

    for (const p of extraProfiles || []) {
      profileMap.set(p.id, p);
    }
  }

  // Filtra Master Admin e Administradores (nunca são excluídos pelo reset)
  const eligibleProfiles = Array.from(profileMap.values()).filter((p) => {
    const email = (p.email || '').trim().toLowerCase();
    if (email === PLATFORM_ADMIN_EMAIL.toLowerCase()) return false;
    if (p.role === 'Admin' || p.is_admin === true) return false;
    return true;
  });

  if (eligibleProfiles.length === 0) {
    return { exclusiveToTenant: [] as any[], sharedWithOtherTenants: [] as { profile: any; otherTenantId: string }[] };
  }

  const eligibleIds = eligibleProfiles.map((p) => p.id);
  const { data: allAssocs } = await supabase
    .from('profile_tenants')
    .select('profile_id, tenant_id')
    .in('profile_id', eligibleIds);

  const otherTenantsByProfile = new Map<string, Set<string>>();
  for (const a of allAssocs || []) {
    if (a.tenant_id && a.tenant_id !== tenantId) {
      if (!otherTenantsByProfile.has(a.profile_id)) {
        otherTenantsByProfile.set(a.profile_id, new Set());
      }
      otherTenantsByProfile.get(a.profile_id)!.add(a.tenant_id);
    }
  }

  const exclusiveToTenant: any[] = [];
  const sharedWithOtherTenants: { profile: any; otherTenantId: string }[] = [];

  for (const p of eligibleProfiles) {
    const otherSet = otherTenantsByProfile.get(p.id) || new Set<string>();
    if (p.tenant_id && p.tenant_id !== tenantId) {
      otherSet.add(p.tenant_id);
    }

    if (otherSet.size > 0) {
      // Usuário também pertence a outra imobiliária (ex: produção) — NUNCA deletar conta/perfil!
      const [firstOtherTenant] = Array.from(otherSet);
      sharedWithOtherTenants.push({ profile: p, otherTenantId: firstOtherTenant });
    } else {
      exclusiveToTenant.push(p);
    }
  }

  return { exclusiveToTenant, sharedWithOtherTenants };
}

// GET: Conta os registros estritamente vinculados ao tenant selecionado
export async function GET(req: NextRequest) {
  try {
    const auth = await verifyMasterAdminStrict(req);
    if (!auth.authorized) {
      return NextResponse.json(
        { error: 'Acesso restrito. Autenticação válida do desenvolvedor master obrigatória.' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const tenantId = validateTenantId(searchParams.get('tenantId'));

    if (!tenantId) {
      return NextResponse.json(
        { error: 'Selecione uma imobiliária válida (UUID) para consultar os contadores.' },
        { status: 400 }
      );
    }

    const supabase = getAdminClient();
    const tenantName = await resolveTenantName(supabase, tenantId);
    if (!tenantName) {
      return NextResponse.json(
        { error: 'Imobiliária não encontrada.' },
        { status: 404 }
      );
    }

    const counts: Record<string, number> = {
      activities: 0,
      deals: 0,
      contacts: 0,
      companies: 0,
      properties: 0,
      images: 0,
      messages: 0,
      conversations: 0,
      goals: 0,
      timeline: 0,
      members: 0,
      sharedMembersProtected: 0
    };

    const [
      actRes,
      dealsRes,
      contactsRes,
      companiesRes,
      propRes,
      msgRes,
      convRes,
      goalsRes,
      timeRes
    ] = await Promise.all([
      supabase.from('activities').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('deals').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('contacts').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('companies').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('properties').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('messages').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('conversations').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('goals').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId),
      supabase.from('timeline').select('*', { count: 'exact', head: true }).eq('tenant_id', tenantId)
    ]);

    counts.activities = actRes.count || 0;
    counts.deals = dealsRes.count || 0;
    counts.contacts = contactsRes.count || 0;
    counts.companies = companiesRes.count || 0;
    counts.properties = propRes.count || 0;
    counts.messages = msgRes.count || 0;
    counts.conversations = convRes.count || 0;
    counts.goals = goalsRes.count || 0;
    counts.timeline = timeRes.count || 0;

    if (counts.properties > 0) {
      const propIds = await fetchAllTenantPropertyIds(supabase, tenantId);
      let imgTotal = 0;
      for (let i = 0; i < propIds.length; i += 200) {
        const chunk = propIds.slice(i, i + 200);
        const { count: piCount } = await supabase
          .from('property_images')
          .select('*', { count: 'exact', head: true })
          .in('property_id', chunk);
        imgTotal += piCount || 0;
      }
      counts.images = imgTotal;
    }

    const memberAnalysis = await findTargetTenantMembers(supabase, tenantId);
    counts.members = memberAnalysis.exclusiveToTenant.length + memberAnalysis.sharedWithOtherTenants.length;
    counts.sharedMembersProtected = memberAnalysis.sharedWithOtherTenants.length;

    return NextResponse.json({
      success: true,
      scope: 'current',
      tenantId,
      tenantName,
      counts
    });
  } catch (error: any) {
    console.error('[API/Admin/Reset] GET error:', error);
    return NextResponse.json({ error: error.message || 'Erro ao contar registros.' }, { status: 500 });
  }
}

// POST: Executa limpeza estritamente isolada para UMA única imobiliária
export async function POST(req: NextRequest) {
  try {
    const auth = await verifyMasterAdminStrict(req);
    if (!auth.authorized) {
      return NextResponse.json(
        { error: 'Acesso restrito. Autenticação válida do desenvolvedor master obrigatória.' },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const {
      confirmationTenantName,
      tenantId: rawTenantId,
      entities = []
    } = body;

    const tenantId = validateTenantId(rawTenantId);
    if (!tenantId) {
      return NextResponse.json(
        { error: 'Limpeza global está bloqueada por segurança. Informe um Tenant ID válido.' },
        { status: 400 }
      );
    }

    if (!Array.isArray(entities) || entities.length === 0) {
      return NextResponse.json(
        { error: 'Selecione pelo menos uma área para limpeza.' },
        { status: 400 }
      );
    }

    const supabase = getAdminClient();
    const officialTenantName = await resolveTenantName(supabase, tenantId);
    if (!officialTenantName) {
      return NextResponse.json(
        { error: 'Imobiliária não encontrada no banco de dados.' },
        { status: 404 }
      );
    }

    // Validação crítica: o nome digitado deve bater exatamente com o nome real do tenant alvo
    if (
      typeof confirmationTenantName !== 'string' ||
      normalizeLabel(confirmationTenantName) !== normalizeLabel(officialTenantName)
    ) {
      return NextResponse.json(
        { error: `Confirmação inválida. Digite exatamente o nome da imobiliária: "${officialTenantName}".` },
        { status: 400 }
      );
    }

    const results: Record<string, { success: boolean; deleted: number; protected?: number; error?: string }> = {};

    // 1. ATIVIDADES & CALENDÁRIO (estritamente .eq('tenant_id', tenantId))
    if (entities.includes('activities')) {
      try {
        const { error, count } = await supabase
          .from('activities')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.activities = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar activities:', err);
        results.activities = { success: false, deleted: 0, error: err.message };
      }
    }

    // 2. MENSAGENS & CONVERSAS
    if (entities.includes('messages')) {
      try {
        const { count: msgCount, error: msgErr } = await supabase
          .from('messages')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (msgErr) throw msgErr;

        const { count: convCount, error: convErr } = await supabase
          .from('conversations')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (convErr) throw convErr;

        results.messages = {
          success: true,
          deleted: (msgCount || 0) + (convCount || 0)
        };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar messages/conversations:', err);
        results.messages = { success: false, deleted: 0, error: err.message };
      }
    }

    // 3. PIPELINE / NEGÓCIOS
    if (entities.includes('deals')) {
      try {
        const { error, count } = await supabase
          .from('deals')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.deals = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar deals:', err);
        results.deals = { success: false, deleted: 0, error: err.message };
      }
    }

    // 4. CLIENTES / LEADS
    if (entities.includes('contacts')) {
      try {
        const { error, count } = await supabase
          .from('contacts')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.contacts = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar contacts:', err);
        results.contacts = { success: false, deleted: 0, error: err.message };
      }
    }

    // 5. EMPRESAS
    if (entities.includes('companies')) {
      try {
        const { error, count } = await supabase
          .from('companies')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.companies = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar companies:', err);
        results.companies = { success: false, deleted: 0, error: err.message };
      }
    }

    // 6. IMÓVEIS & FOTOS (property_images em lotes + properties do tenant)
    if (entities.includes('properties')) {
      try {
        const propIds = await fetchAllTenantPropertyIds(supabase, tenantId);
        let imgDeleted = 0;

        for (let i = 0; i < propIds.length; i += 200) {
          const chunk = propIds.slice(i, i + 200);
          const { count: piCount } = await supabase
            .from('property_images')
            .delete({ count: 'exact' })
            .in('property_id', chunk);
          imgDeleted += piCount || 0;

          // Compatibilidade silenciosa caso exista tabela legada `images`
          try {
            const { count: legacyCount } = await supabase
              .from('images')
              .delete({ count: 'exact' })
              .in('property_id', chunk);
            imgDeleted += legacyCount || 0;
          } catch {
            // Ignora se tabela legada não existir
          }
        }

        const { error, count } = await supabase
          .from('properties')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;

        results.properties = {
          success: true,
          deleted: (count || 0) + imgDeleted
        };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar properties/property_images:', err);
        results.properties = { success: false, deleted: 0, error: err.message };
      }
    }

    // 7. METAS
    if (entities.includes('goals')) {
      try {
        const { error, count } = await supabase
          .from('goals')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.goals = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar goals:', err);
        results.goals = { success: false, deleted: 0, error: err.message };
      }
    }

    // 8. AUDITORIA / TIMELINE (estritamente do tenantId — SEM fallback global!)
    if (entities.includes('timeline')) {
      try {
        const { error, count } = await supabase
          .from('timeline')
          .delete({ count: 'exact' })
          .eq('tenant_id', tenantId);
        if (error) throw error;
        results.timeline = { success: true, deleted: count || 0 };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar timeline:', err);
        results.timeline = { success: false, deleted: 0, error: err.message };
      }
    }

    // 9. USUÁRIOS (Preserva Master, Admins e qualquer usuário que também atue em outra imobiliária!)
    if (entities.includes('members')) {
      try {
        const { exclusiveToTenant, sharedWithOtherTenants } = await findTargetTenantMembers(supabase, tenantId);
        let membersDeleted = 0;

        // A) Usuários compartilhados com outra imobiliária: apenas remove o vínculo com ESTE tenant
        for (const item of sharedWithOtherTenants) {
          await supabase
            .from('profile_tenants')
            .delete()
            .eq('profile_id', item.profile.id)
            .eq('tenant_id', tenantId);

          if (item.profile.tenant_id === tenantId) {
            await supabase
              .from('profiles')
              .update({ tenant_id: item.otherTenantId })
              .eq('id', item.profile.id);
          }
        }

        // B) Usuários exclusivos deste tenant: remove associações, perfil e Auth
        if (exclusiveToTenant.length > 0) {
          const exclusiveIds = exclusiveToTenant.map((m) => m.id);

          await supabase
            .from('profile_tenants')
            .delete()
            .eq('tenant_id', tenantId)
            .in('profile_id', exclusiveIds);

          const { count: pCount, error: pErr } = await supabase
            .from('profiles')
            .delete({ count: 'exact' })
            .in('id', exclusiveIds);
          if (pErr) throw pErr;
          membersDeleted = pCount || 0;

          if (supabaseServiceKey) {
            for (const mId of exclusiveIds) {
              try {
                await supabase.auth.admin.deleteUser(mId);
              } catch (authErr) {
                console.warn(`[Reset] Não foi possível remover usuário ${mId} do Auth:`, authErr);
              }
            }
          }
        }

        results.members = {
          success: true,
          deleted: membersDeleted,
          protected: sharedWithOtherTenants.length
        };
      } catch (err: any) {
        console.error('[Reset] Erro ao deletar members:', err);
        results.members = { success: false, deleted: 0, error: err.message };
      }
    }

    // Registra log de auditoria no próprio tenant limpo (se a auditoria não foi selecionada para limpeza)
    if (!entities.includes('timeline')) {
      try {
        await supabase.from('timeline').insert({
          tenant_id: tenantId,
          owner_id: auth.email,
          title: 'Reset Isolado de Imobiliária Executado',
          content: `O administrador mestre (${auth.email}) executou a limpeza isolada da imobiliária "${officialTenantName}". Áreas limpas: ${entities.join(', ')}.`,
          category: 'audit',
          type: 'system_reset',
          severity: 'critical'
        });
      } catch (logErr) {
        console.warn('[Reset] Aviso ao registrar log de auditoria do reset:', logErr);
      }
    }

    return NextResponse.json({
      success: true,
      message: `Limpeza isolada da imobiliária "${officialTenantName}" concluída com sucesso!`,
      executedAt: new Date().toISOString(),
      scope: 'current',
      tenantId,
      tenantName: officialTenantName,
      results
    });
  } catch (error: any) {
    console.error('[API/Admin/Reset] POST error:', error);
    return NextResponse.json({ error: error.message || 'Erro interno ao executar limpeza.' }, { status: 500 });
  }
}
