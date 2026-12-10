import { NextRequest, NextResponse } from 'next/server';
import { getSupabase, getAuthenticatedUser } from '@/lib/server-auth';
import { isPlatformAdmin } from '@/lib/constants';
import { safeJsonParse } from '@/lib/safe-storage';
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } from '@/lib/supabase-config';

const supabaseUrl = SUPABASE_URL;
const supabaseAnonKey = SUPABASE_ANON_KEY;
const supabaseServiceKey = SUPABASE_SERVICE_ROLE_KEY;

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function verifyAuditUserStrict(req: NextRequest): Promise<{ id: string; email?: string } | null> {
  const rawHeader = req.headers.get('Authorization');
  const token = (rawHeader?.startsWith('Bearer ') ? rawHeader.substring(7) : '').trim();
  if (!token) return null;

  try {
    const verifyClient = createClient(supabaseUrl, supabaseServiceKey || supabaseAnonKey, {
      auth: { persistSession: false }
    });
    const { data, error } = await verifyClient.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    return {
      id: data.user.id,
      email: data.user.email || undefined
    };
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  try {
    const supabase = getSupabase(req);
    const authUser = await verifyAuditUserStrict(req);

    if (!authUser || !authUser.id) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 });
    }

    const { data: userProfile, error: profileErr } = await supabase
      .from('profiles')
      .select('role, is_admin, tenant_id, email')
      .eq('id', authUser.id)
      .maybeSingle();

    if (profileErr) {
      console.warn('[API/Audit] Erro ao carregar perfil:', profileErr);
    }

    const isMaster = isPlatformAdmin(authUser.email) || isPlatformAdmin(userProfile?.email);
    const isTenantAdmin = userProfile?.role === 'Admin' || userProfile?.is_admin === true;

    if (!isMaster && !isTenantAdmin) {
      return NextResponse.json({ 
        error: 'Acesso restrito. Apenas administradores e o usuário master têm permissão para acessar a auditoria.' 
      }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const requestedTenantId = searchParams.get('tenantId')?.trim() || '';
    const actionFilter = searchParams.get('action');
    const severityFilter = searchParams.get('severity');
    const userIdFilter = searchParams.get('userId');
    const limitParam = parseInt(searchParams.get('limit') || '150', 10);
    const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 150, 1), 500);

    let query = supabase
      .from('timeline')
      .select('*')
      .eq('category', 'audit')
      .order('created_at', { ascending: false })
      .limit(limit);

    // Isolamento estrito por imobiliária (fail-closed)
    if (isMaster) {
      if (requestedTenantId && requestedTenantId !== 'all') {
        if (!UUID_REGEX.test(requestedTenantId)) {
          return NextResponse.json({ error: 'Identificador de imobiliária inválido.' }, { status: 400 });
        }
        query = query.eq('tenant_id', requestedTenantId);
      }
    } else {
      const allowedTenants = new Set<string>();
      if (userProfile?.tenant_id && UUID_REGEX.test(userProfile.tenant_id)) {
        allowedTenants.add(userProfile.tenant_id);
      }

      const { data: assocs } = await supabase
        .from('profile_tenants')
        .select('tenant_id')
        .eq('profile_id', authUser.id);
      if (Array.isArray(assocs)) {
        for (const a of assocs) {
          if (a?.tenant_id && UUID_REGEX.test(a.tenant_id)) {
            allowedTenants.add(a.tenant_id);
          }
        }
      }

      let scopedTenantId: string | null = null;
      if (requestedTenantId && requestedTenantId !== 'all' && allowedTenants.has(requestedTenantId)) {
        scopedTenantId = requestedTenantId;
      } else if (userProfile?.tenant_id && allowedTenants.has(userProfile.tenant_id)) {
        scopedTenantId = userProfile.tenant_id;
      } else if (allowedTenants.size > 0) {
        scopedTenantId = Array.from(allowedTenants)[0];
      }

      // Fail-closed: nunca consultar sem tenant_id para usuários não-master
      if (!scopedTenantId) {
        return NextResponse.json({
          logs: [],
          isMaster: false,
          isTenantAdmin,
          total: 0
        });
      }

      query = query.eq('tenant_id', scopedTenantId);
    }

    if (userIdFilter && userIdFilter !== 'all') {
      if (!UUID_REGEX.test(userIdFilter)) {
        return NextResponse.json({ error: 'Filtro de usuário inválido.' }, { status: 400 });
      }
      query = query.eq('created_by', userIdFilter);
    }

    const { data: logs, error: logsError } = await query;

    if (logsError) {
      console.error('[API/Audit] Erro ao buscar logs:', logsError);
      return NextResponse.json({ error: logsError.message }, { status: 500 });
    }

    let filteredLogs = logs || [];

    // Shielding: Non-master administrators should never see platform master actions
    if (!isMaster) {
      filteredLogs = filteredLogs.filter((log: any) => {
        const email = (log.metadata?.userEmail || log.author_name || '').toLowerCase();
        return !isPlatformAdmin(email);
      });
    }

    if (actionFilter && actionFilter !== 'all') {
      filteredLogs = filteredLogs.filter((log: any) => log.metadata?.action === actionFilter);
    }
    if (severityFilter && severityFilter !== 'all') {
      filteredLogs = filteredLogs.filter((log: any) => log.metadata?.severity === severityFilter);
    }

    return NextResponse.json({
      logs: filteredLogs,
      isMaster,
      isTenantAdmin,
      total: filteredLogs.length
    });
  } catch (error: any) {
    console.error('[API/Audit] Erro geral:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));

    const clientIp = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 
                     req.headers.get('x-real-ip') || 
                     '127.0.0.1';
    const userAgent = req.headers.get('user-agent') || body.metadata?.userAgent || 'Desconhecido';

    // 1. Resolve token from header or body
    const rawHeader = req.headers.get('Authorization');
    const token = (rawHeader?.startsWith('Bearer ') ? rawHeader.substring(7) : (body.token || '')).trim();
    const effectiveAuthHeader = token ? `Bearer ${token}` : rawHeader;

    // 2. Build authenticated Supabase client
    let supabase: any;
    if (supabaseServiceKey) {
      supabase = createClient(supabaseUrl, supabaseServiceKey, { auth: { persistSession: false } });
    } else if (effectiveAuthHeader) {
      supabase = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: effectiveAuthHeader } },
        auth: { persistSession: false }
      });
    } else {
      supabase = getSupabase(req);
    }

    // 3. Resolve authenticated user from JWT token
    let authUser = getAuthenticatedUser(req);
    if (!authUser && token) {
      try {
        const parts = token.split('.');
        if (parts.length === 3) {
          const payloadBase64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
          const payloadJson = Buffer.from(payloadBase64, 'base64').toString('utf-8');
          const payload = safeJsonParse<any>(payloadJson);
          if (payload?.sub) {
            authUser = {
              id: payload.sub,
              email: payload.email,
              role: payload.role
            };
          }
        }
      } catch {}
    }

    // Ghost Mode for Master / Platform Admin:
    // Discard any logs originating from the Platform Admin (Master) so tenant audit logs remain clean and private
    const resolvedEmail = (authUser?.email || body.userEmail || '').trim().toLowerCase();
    if (isPlatformAdmin(resolvedEmail)) {
      return NextResponse.json({ success: true, ghostMode: true, message: 'Ghost mode ativo para o usuário Master.' });
    }

    let userId = authUser?.id || body.userId;
    let tenantId = body.tenantId;

    if (!tenantId && userId) {
      const { data: p } = await supabase
        .from('profiles')
        .select('tenant_id, display_name, email')
        .eq('id', userId)
        .maybeSingle();
      if (p?.email && isPlatformAdmin(p.email)) {
        return NextResponse.json({ success: true, ghostMode: true, message: 'Ghost mode ativo para o usuário Master.' });
      }
      tenantId = p?.tenant_id;
    }

    // Resilient fallback by email if tenantId or userId is still undefined
    const emailToLookup = (authUser?.email || body.userEmail || '').trim().toLowerCase();
    if ((!tenantId || !userId) && emailToLookup) {
      const { data: pByEmail } = await supabase
        .from('profiles')
        .select('id, tenant_id, display_name')
        .eq('email', emailToLookup)
        .maybeSingle();
      if (pByEmail) {
        if (!userId) userId = pByEmail.id;
        if (!tenantId) tenantId = pByEmail.tenant_id;
      }
    }

    // Safety fallback for foreign key constraints on timeline table (owner_id, created_by)
    if (!userId) {
      const { data: adminProfile } = await supabase
        .from('profiles')
        .select('id')
        .eq('email', 'ggsalles@gmail.com')
        .maybeSingle();
      if (adminProfile?.id) {
        userId = adminProfile.id;
      }
    }

    const authorName = body.userName || authUser?.email || body.userEmail || 'Sistema';

    const insertPayload = {
      type: 'system',
      category: 'audit',
      title: body.title || 'Registro de Auditoria',
      content: body.content || '',
      related_id: body.relatedId || '00000000-0000-0000-0000-000000000000',
      owner_id: userId || null,
      created_by: userId || null,
      author_name: authorName,
      tenant_id: tenantId || null,
      metadata: {
        ...(body.metadata || {}),
        action: body.action || 'GENERAL_AUDIT',
        severity: body.severity || 'info',
        entityType: body.entityType || 'system',
        ip: clientIp,
        userAgent,
        userEmail: authUser?.email || body.userEmail,
        recordedAt: new Date().toISOString()
      }
    };

    const { data, error } = await supabase
      .from('timeline')
      .insert(insertPayload)
      .select('id');

    if (error) {
      console.warn('[API/Audit] Falha ao gravar log na timeline:', error.message);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const logId = Array.isArray(data) && data[0]?.id ? data[0].id : null;
    return NextResponse.json({ success: true, logId });
  } catch (error: any) {
    console.error('[API/Audit] POST Error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const supabase = getSupabase(req);
    const authUser = await verifyAuditUserStrict(req);

    if (!authUser || !authUser.id) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 });
    }

    const { data: userProfile, error: profileErr } = await supabase
      .from('profiles')
      .select('role, is_admin, tenant_id, email')
      .eq('id', authUser.id)
      .maybeSingle();

    if (profileErr) {
      console.warn('[API/Audit] Erro ao carregar perfil:', profileErr);
    }

    const isMaster = isPlatformAdmin(authUser.email) || isPlatformAdmin(userProfile?.email);

    if (!isMaster) {
      return NextResponse.json({ 
        error: 'Acesso restrito. Apenas o usuário master da plataforma tem permissão para limpar a auditoria.' 
      }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const requestedTenantId = searchParams.get('tenantId')?.trim() || '';

    if (!requestedTenantId || requestedTenantId === 'all' || !UUID_REGEX.test(requestedTenantId)) {
      return NextResponse.json({
        error: 'Limpeza global bloqueada por segurança. Selecione uma imobiliária específica para limpar apenas os logs dela.'
      }, { status: 400 });
    }

    const { error: deleteErr, count } = await supabase
      .from('timeline')
      .delete({ count: 'exact' })
      .eq('category', 'audit')
      .eq('tenant_id', requestedTenantId);

    if (deleteErr) {
      console.error('[API/Audit] Erro ao limpar logs:', deleteErr);
      return NextResponse.json({ error: deleteErr.message }, { status: 500 });
    }

    return NextResponse.json({ 
      success: true, 
      message: 'Logs de auditoria da imobiliária selecionada excluídos com sucesso.',
      count
    });
  } catch (error: any) {
    console.error('[API/Audit] DELETE Error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
