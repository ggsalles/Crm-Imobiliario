"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Sidebar } from "@/components/sidebar";
import { 
  Plus, 
  ChevronLeft, 
  ChevronRight,
  Globe, 
  RotateCcw, 
  Home, 
  Loader2,
  AlertCircle,
  Sparkles
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { ConfirmDeleteModal } from "@/components/ui/ConfirmDeleteModal";
import { useAuth } from "@/providers/auth-provider";
import { useRouter } from "next/navigation";
import { recordAuditEvent } from "@/lib/audit";
import { 
  subscribeToProperties, 
  getProperties,
  clearPropertiesCache,
  deleteProperty, 
  togglePropertyFeatured,
  Property, 
  getContacts, 
  Contact,
  getCachedProperties,
  getCachedContacts
} from "@/lib/db";
import { cn, formatCurrencyBRL, parseCurrencyBRLToNumber } from "@/lib/utils";
import { matchSearchTerms, normalizeSearchText } from "@/lib/search-utils";
import { matchPropertyType } from "@/lib/property-types";
import { toast } from "sonner";

// Modular Components
import { PropertyCard } from "@/components/properties/PropertyCard";
import { PropertyFilterBar } from "@/components/properties/PropertyFilterBar";
import { PropertyPagination } from "@/components/properties/PropertyPagination";
import { PropertyForm } from "@/components/properties/PropertyForm";
import { PropertyMapModal } from "@/components/properties/PropertyMapModal";
import { PropertyShareModal } from "@/components/properties/PropertyShareModal";
import { VitrineShareModal } from "@/components/properties/VitrineShareModal";
import { CreateDealFromPropertyModal } from "@/components/properties/CreateDealFromPropertyModal";
import { PropertyDetailModal } from "@/components/properties/PropertyDetailModal";
import { CustomShowcaseModal } from "@/components/properties/CustomShowcaseModal";

export default function PropertiesPage() {
  const { user, profile, loading: authLoading } = useAuth();
  const router = useRouter();

  const [view, setView] = useState<'list' | 'form'>('list');
  const [properties, setProperties] = useState<Property[]>(() => {
    const cached = getCachedProperties();
    return cached && cached.length > 0 ? cached : [];
  });
  const [contacts, setContacts] = useState<Contact[]>(() => {
    const cached = getCachedContacts();
    return cached && cached.length > 0 ? cached : [];
  });
  const [loading, setLoading] = useState(() => {
    const cached = getCachedProperties();
    return !(cached && cached.length > 0);
  });

  // Modals & Selection States
  const [editingProperty, setEditingProperty] = useState<Property | null>(null);
  const [propertyToDelete, setPropertyToDelete] = useState<Property | null>(null);
  const [isDeletingProperty, setIsDeletingProperty] = useState(false);
  const [activeMapProperty, setActiveMapProperty] = useState<Property | null>(null);
  const [sharingProperty, setSharingProperty] = useState<Property | null>(null);
  const [sharingText, setSharingText] = useState("");
  const [isVitrineModalOpen, setIsVitrineModalOpen] = useState(false);
  const [propertyForNewDeal, setPropertyForNewDeal] = useState<Property | null>(null);
  const [viewingProperty, setViewingProperty] = useState<Property | null>(null);
  const [highlightedPropertyId, setHighlightedPropertyId] = useState<string | null>(null);

  // Curated VIP Showcase Selection State
  const [selectedPropertyIds, setSelectedPropertyIds] = useState<string[]>([]);
  const [isCustomShowcaseModalOpen, setIsCustomShowcaseModalOpen] = useState(false);

  const handleToggleSelectProperty = (propertyId: string) => {
    setSelectedPropertyIds((prev) =>
      prev.includes(propertyId) ? prev.filter((id) => id !== propertyId) : [...prev, propertyId]
    );
  };

  // Filters State
  const [search, setSearch] = useState("");
  const [searchStreet, setSearchStreet] = useState("");
  const [selectedNeighborhood, setSelectedNeighborhood] = useState("all");
  const [displayMinPrice, setDisplayMinPrice] = useState("");
  const [displayMaxPrice, setDisplayMaxPrice] = useState("");
  const [bedroomsFilter, setBedroomsFilter] = useState<string>("all");
  const [parkingFilter, setParkingFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [filterType, setFilterType] = useState<string>("all");
  const [selectedFilterTags, setSelectedFilterTags] = useState<string[]>([]);
  const [onlyFeaturedFilter, setOnlyFeaturedFilter] = useState(false);

  // Pagination State
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number | 'all'>(24);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const handlePageChange = useCallback((newPage: number) => {
    setCurrentPage(newPage);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const handlePageSizeChange = useCallback((newSize: number | 'all') => {
    setPageSize(newSize);
    setCurrentPage(1);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  // WhatsApp Message Generator
  const generateWhatsappMessage = useCallback((property: Property) => {
    const priceFormatted = new Intl.NumberFormat('pt-BR', { 
      style: 'currency', 
      currency: 'BRL', 
      maximumFractionDigits: 0 
    }).format(property.price);

    const financingTxt = property.acceptsFinancing ? "Sim" : "Não";
    
    let photosText = "";
    if (property.imageUrls && property.imageUrls.length > 0) {
      photosText = "\n📸 *Fotos do Imóvel:*\n" + property.imageUrls.map((url, i) => `Imagem ${i+1}: ${url}`).join("\n");
    }

    const brokerIdentifier = profile?.id || profile?.email || '';
    const brokerParam = brokerIdentifier ? `?broker=${encodeURIComponent(brokerIdentifier)}` : '';
    const publicUrl = typeof window !== 'undefined' 
      ? `${window.location.origin}/p/${property.id}${brokerParam}`
      : `https://sales-score-crm.com/p/${property.id}${brokerParam}`;

    const refCode = property.referenceCode || (property as any).reference_code;

    const brokerSignature = profile?.displayName || profile?.email
      ? `\n👤 *Consultor(a) Responsável:* ${profile.displayName || 'Corretor'}\n${profile.email ? `✉️ *E-mail:* ${profile.email}\n` : ''}`
      : '';

    return `✨ *OPORTUNIDADE IMOBILIÁRIA* ✨
${refCode ? `🏷️ *Código de Referência:* #${refCode}\n` : ''}🏡 *${property.title}*
${property.buildingName ? `🏢 *Edifício/Condomínio:* ${property.buildingName}\n` : ''}
📍 *Localização:* ${property.location}
💰 *Valor:* ${priceFormatted}
${property.condoFee && property.condoFee > 0 ? `🏢 *Condomínio:* ${formatCurrencyBRL(property.condoFee)}/mês\n` : ''}${property.iptu && property.iptu > 0 ? `🏛️ *IPTU:* ${formatCurrencyBRL(property.iptu)}/ano\n` : ''}
📐 *Área:* ${property.area} m²
🛏 *Quartos:* ${property.bedrooms} dormitórios
🚿 *Banheiros:* ${property.bathrooms} banheiros
🚗 *Vagas:* ${property.parkingSpots} vagas
✍️ *Tipo:* ${property.type.substring(0,1).toUpperCase() + property.type.substring(1)}
🏦 *Aceita Financiamento:* ${financingTxt}
${property.tags && property.tags.length > 0 ? `✨ *Diferenciais:* ${property.tags.join(', ')}\n` : ''}
📄 *Descrição do Imóvel:*
${property.description || "Consulte-nos para mais detalhes!"}
${photosText}

🔗 *Link Público de Captura (Instagram/Bio):*
${publicUrl}

---
${brokerSignature}Estou à disposição para agendarmos uma visita e simularmos as melhores condições! 🚀`;
  }, [profile]);

  useEffect(() => {
    if (sharingProperty) {
      setSharingText(generateWhatsappMessage(sharingProperty));
    } else {
      setSharingText("");
    }
  }, [sharingProperty, generateWhatsappMessage]);

  // Auth protection & Realtime subscriptions
  useEffect(() => {
    if (!authLoading && !user) {
      window.location.replace("/login");
      return;
    }

    if (!user || !profile) return;
    
    // Limpa imediatamente lista em memória ao alternar de imobiliária
    if (profile.tenantId) {
      setProperties((prev) => prev.filter(p => p.tenantId === profile.tenantId));
    }

    // Todos os corretores da imobiliária acessam o inventário unificado da empresa
    const unsubscribe = subscribeToProperties((data) => {
      const activeTid = profile.tenantId;
      const isolated = activeTid
        ? data.filter(p => p.tenantId === activeTid || (!p.tenantId && activeTid === '11111111-1111-1111-1111-111111111111'))
        : data;
      setProperties(isolated);
      setLoading(false);
    });

    getContacts().then(data => {
      if (Array.isArray(data)) {
        setContacts(data);
      }
    }).catch(err => {
      console.error("Error loading contacts in properties page:", err);
    });

    return () => unsubscribe();
  }, [user, profile, authLoading, router]);

  // Safety network watchdog: only flag connection timeout after 35 seconds of waiting
  const [fetchTimeoutReached, setFetchTimeoutReached] = useState(false);

  useEffect(() => {
    if (properties.length > 0) {
      setFetchTimeoutReached(false);
      return;
    }
    if (!loading) return;

    const timer = setTimeout(() => {
      if (loading && properties.length === 0) {
        setFetchTimeoutReached(true);
        setLoading(false);
      }
    }, 35000);
    return () => clearTimeout(timer);
  }, [loading, properties.length]);

  const handleRetryFetch = useCallback(() => {
    setLoading(true);
    setFetchTimeoutReached(false);
    clearPropertiesCache();
    getProperties(undefined, 10000, true).then(data => {
      if (Array.isArray(data)) {
        setProperties(data);
      }
    }).catch(err => {
      console.error("Erro ao tentar recarregar imóveis:", err);
      toast.error("Erro ao conectar ao banco de dados.");
    }).finally(() => {
      setLoading(false);
    });
  }, []);

  // Neighborhoods Memo
  const availableNeighborhoods = useMemo(() => {
    const set = new Set<string>();
    properties.forEach(p => {
      if (p.neighborhood && p.neighborhood.trim()) {
        set.add(p.neighborhood.trim());
      }
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [properties]);

  const selectedPropertiesList = useMemo(() => {
    return properties.filter((p) => selectedPropertyIds.includes(p.id));
  }, [properties, selectedPropertyIds]);

  // Filtered Properties Memo
  const filteredProperties = useMemo(() => {
    if (typeof window === 'undefined') return [];
    
    const query = search.trim().toLowerCase();
    const streetQuery = searchStreet.trim().toLowerCase();
    const minPriceNum = displayMinPrice ? parseCurrencyBRLToNumber(displayMinPrice) : 0;
    const maxPriceNum = displayMaxPrice ? parseCurrencyBRLToNumber(displayMaxPrice) : 0;

    return properties.filter((p) => {
      if (onlyFeaturedFilter && !p.isFeatured) return false;

      // 1. Busca Geral (Omni-search): suporta partes do título, código, rua + número, condomínio, etc.
      if (query) {
        const fullTarget = [
          p.referenceCode || (p as any).reference_code || "",
          p.title,
          p.street,
          p.number,
          p.complement,
          p.buildingName,
          p.neighborhood,
          p.city,
          p.state,
          p.location,
          p.cep,
          p.id,
          p.description,
          ...(p.tags || [])
        ].filter(Boolean).join(" ");

        if (!matchSearchTerms(fullTarget, query)) {
          return false;
        }
      }

      if (selectedFilterTags.length > 0) {
        const pTagsLower = (p.tags || []).map(t => t.toLowerCase());
        const pDescLower = (p.description || '').toLowerCase();
        const matchAllSelected = selectedFilterTags.every(tag => {
          const target = tag.toLowerCase();
          return pTagsLower.includes(target) || pDescLower.includes(target);
        });
        if (!matchAllSelected) return false;
      }

      // 2. Filtro de Rua / Logradouro / Número: pesquisa flexível por nome da rua + número
      if (streetQuery) {
        const addressTarget = [
          p.street,
          p.number,
          p.complement,
          p.neighborhood,
          p.city,
          p.state,
          p.location,
          p.cep,
          p.buildingName
        ].filter(Boolean).join(" ");

        if (!matchSearchTerms(addressTarget, streetQuery)) {
          return false;
        }
      }

      if (filterType !== "all") {
        if (!matchPropertyType(p.type, filterType)) return false;
      }
      if (statusFilter !== "all" && p.status !== statusFilter) return false;

      if (selectedNeighborhood !== "all") {
        const normSelected = normalizeSearchText(selectedNeighborhood);
        const normPNeigh = normalizeSearchText(p.neighborhood);
        const normPLoc = normalizeSearchText(p.location);
        if (normPNeigh !== normSelected && !normPLoc.includes(normSelected)) return false;
      }

      const price = Number(p.price) || 0;
      if (minPriceNum > 0 && price < minPriceNum) return false;
      if (maxPriceNum > 0 && price > maxPriceNum) return false;

      if (bedroomsFilter !== "all") {
        const pBeds = Number(p.bedrooms) || 0;
        if (bedroomsFilter === "4+") {
          if (pBeds < 4) return false;
        } else {
          const reqBeds = Number(bedroomsFilter);
          if (pBeds !== reqBeds) return false;
        }
      }

      if (parkingFilter !== "all") {
        const pSpots = Number(p.parkingSpots) || 0;
        if (parkingFilter === "2+") {
          if (pSpots < 2) return false;
        } else {
          const reqSpots = Number(parkingFilter);
          if (pSpots !== reqSpots) return false;
        }
      }

      return true;
    });
  }, [
    properties,
    search,
    searchStreet,
    filterType,
    statusFilter,
    selectedNeighborhood,
    displayMinPrice,
    displayMaxPrice,
    bedroomsFilter,
    parkingFilter,
    selectedFilterTags,
    onlyFeaturedFilter
  ]);

  // Reset page when filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [
    search,
    searchStreet,
    filterType,
    statusFilter,
    selectedNeighborhood,
    displayMinPrice,
    displayMaxPrice,
    bedroomsFilter,
    parkingFilter,
    selectedFilterTags,
    onlyFeaturedFilter
  ]);

  const totalPages = useMemo(() => {
    if (pageSize === 'all') return 1;
    return Math.max(1, Math.ceil(filteredProperties.length / pageSize));
  }, [filteredProperties.length, pageSize]);

  const paginatedProperties = useMemo(() => {
    if (pageSize === 'all') return filteredProperties;
    const start = (currentPage - 1) * pageSize;
    return filteredProperties.slice(start, start + pageSize);
  }, [filteredProperties, currentPage, pageSize]);

  // Active filters count
  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (search.trim()) count++;
    if (searchStreet.trim()) count++;
    if (selectedNeighborhood !== "all") count++;
    if (displayMinPrice.trim()) count++;
    if (displayMaxPrice.trim()) count++;
    if (bedroomsFilter !== "all") count++;
    if (parkingFilter !== "all") count++;
    if (statusFilter !== "all") count++;
    if (filterType !== "all") count++;
    if (onlyFeaturedFilter) count++;
    if (selectedFilterTags.length > 0) count += selectedFilterTags.length;
    return count;
  }, [
    search,
    searchStreet,
    selectedNeighborhood,
    displayMinPrice,
    displayMaxPrice,
    bedroomsFilter,
    parkingFilter,
    statusFilter,
    filterType,
    selectedFilterTags,
    onlyFeaturedFilter
  ]);

  const clearAllFilters = useCallback(() => {
    setSearch("");
    setSearchStreet("");
    setSelectedNeighborhood("all");
    setDisplayMinPrice("");
    setDisplayMaxPrice("");
    setBedroomsFilter("all");
    setParkingFilter("all");
    setStatusFilter("all");
    setFilterType("all");
    setSelectedFilterTags([]);
    setOnlyFeaturedFilter(false);
    recordAuditEvent({
      action: 'SEARCH_PROPERTIES',
      title: 'Limpeza de Filtros do Catálogo',
      content: 'Usuário limpou todos os filtros aplicados no catálogo de imóveis.',
      severity: 'low',
      category: 'modification'
    });
  }, []);

  const setPricePreset = useCallback((min: number | null, max: number | null) => {
    setDisplayMinPrice(min ? formatCurrencyBRL(min) : "");
    setDisplayMaxPrice(max ? formatCurrencyBRL(max) : "");
  }, []);

  const handleToggleFeatured = async (property: Property) => {
    const nextVal = !property.isFeatured;
    setProperties(prev => prev.map(p => p.id === property.id ? { ...p, isFeatured: nextVal } : p));
    try {
      await togglePropertyFeatured(property.id, nextVal);
      toast.success(nextVal ? "Imóvel marcado como Destaque!" : "Imóvel removido dos Destaques.");
      recordAuditEvent({
        action: 'UPDATE_PROPERTY',
        title: nextVal ? 'Imóvel Destacado' : 'Destaque Removido',
        content: `Imóvel "${property.title}" ${nextVal ? 'foi destacado na vitrine.' : 'teve o destaque removido.'}`,
        severity: 'low',
        entityId: property.id,
        entityType: 'property'
      });
    } catch {
      setProperties(prev => prev.map(p => p.id === property.id ? { ...p, isFeatured: property.isFeatured } : p));
      toast.error("Não foi possível atualizar o status de destaque.");
    }
  };

  const confirmDeleteProperty = async () => {
    if (!propertyToDelete) return;
    const target = propertyToDelete;
    const id = target.id;

    setIsDeletingProperty(true);
    const toastId = toast.loading("Excluindo imóvel...");
    setProperties(prev => prev.filter(p => p.id !== id));
    
    try {
      await deleteProperty(id);
      recordAuditEvent({
        action: 'DELETE_PROPERTY',
        title: 'Exclusão de Imóvel',
        content: `Imóvel "${target?.title || id}" foi excluído do catálogo.`,
        severity: 'high',
        category: 'deletion',
        relatedId: id,
        entityType: 'property',
        metadata: {
          title: target?.title,
          price: target?.price,
          location: target?.location
        }
      });
      toast.success("Imóvel excluído com sucesso.", { id: toastId });
      setPropertyToDelete(null);
    } catch (err: any) {
      setProperties(prev => [...prev, target]);
      toast.error(`Erro ao excluir: ${err.message || "Falha técnica"}`, { id: toastId });
    } finally {
      setIsDeletingProperty(false);
    }
  };

  const handleNew = useCallback(() => {
    setEditingProperty(null);
    setView('form');
  }, []);

  const handleEdit = useCallback((property: Property) => {
    setEditingProperty(property);
    setView('form');
    recordAuditEvent({
      action: 'VIEW_PROPERTY_DETAILS',
      title: 'Consulta a Ficha do Imóvel',
      content: `Usuário consultou os dados cadastrais do imóvel "${property.title}".`,
      severity: 'low',
      category: 'modification',
      relatedId: property.id,
      entityId: property.id,
      entityType: 'property',
      metadata: {
        title: property.title,
        price: property.price,
        location: property.location
      }
    });
  }, []);

  if (authLoading) {
    return (
      <div className="flex min-h-screen bg-background items-center justify-center">
        <Loader2 className="w-10 h-10 text-primary animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-background text-foreground font-sans overflow-hidden">
      <Sidebar />
      
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden relative">
        <header className="h-14 md:h-16 bg-card border-b border-border pl-14 md:pl-6 px-3 sm:px-4 md:px-5 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            {view === 'form' && (
              <button 
                type="button"
                onClick={() => setView('list')}
                className="w-8 h-8 rounded-full hover:bg-muted flex items-center justify-center transition-colors border border-border cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
            <div>
              <h2 className="text-base md:text-lg font-bold text-foreground tracking-tight uppercase">
                {view === 'list' ? 'Inventário de Imóveis' : editingProperty ? 'Editar Unidade' : 'Cadastrar Unidade'}
              </h2>
              <p className="text-[9px] text-muted-foreground font-medium uppercase tracking-wider mt-0.5">
                {view === 'list' ? (loading && properties.length === 0 ? 'Sincronizando inventário...' : `${properties.length} imóveis ativos`) : 'Preencha as especificações técnicas'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            {view === 'list' && (
              <>
                <div className="p-1.5 sm:p-2 rounded-lg bg-primary/10 text-primary border border-primary/20 flex items-center gap-1.5" title="Conexão em tempo real ativa">
                  <div className="w-1.5 h-1.5 bg-primary rounded-full animate-pulse" />
                  <span className="text-[9px] font-bold uppercase tracking-tight hidden sm:inline">Ao Vivo</span>
                </div>
                {selectedPropertyIds.length > 0 && (
                  <button 
                    type="button"
                    onClick={() => setIsCustomShowcaseModalOpen(true)}
                    className="flex items-center gap-1.5 px-3 sm:px-3.5 py-2 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-zinc-950 font-black rounded-xl text-xs uppercase tracking-wider shadow-md shadow-amber-500/25 active:scale-[0.98] transition-all cursor-pointer"
                    title="Gerar Vitrine VIP para Cliente com os imóveis selecionados"
                  >
                    <Sparkles className="w-3.5 h-3.5 fill-zinc-950" />
                    <span className="hidden sm:inline">Vitrine VIP ({selectedPropertyIds.length})</span>
                    <span className="sm:hidden">VIP ({selectedPropertyIds.length})</span>
                  </button>
                )}
                <button 
                  type="button"
                  onClick={() => setIsVitrineModalOpen(true)}
                  className="flex items-center gap-1.5 px-3 sm:px-3.5 py-2 bg-card hover:bg-muted text-foreground border border-border rounded-xl text-xs font-bold uppercase tracking-wider shadow-2xs transition-all cursor-pointer"
                  title="Abrir e compartilhar a Vitrine Pública de Imóveis com seus clientes"
                >
                  <Globe className="w-3.5 h-3.5 text-primary" />
                  <span className="hidden sm:inline">Vitrine Pública</span>
                  <span className="sm:hidden">Vitrine</span>
                </button>
                <button 
                  type="button"
                  onClick={handleNew}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-primary text-primary-foreground rounded-xl text-xs font-bold uppercase tracking-wider shadow-md shadow-primary/20 hover:opacity-90 active:scale-[0.98] transition-all cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Novo Imóvel
                </button>
              </>
            )}
            {view === 'form' && (
              <button 
                type="button"
                onClick={() => setView('list')}
                className="px-4 py-2 bg-muted text-muted-foreground rounded-xl text-xs font-bold uppercase tracking-wider hover:bg-muted/80 transition-all cursor-pointer"
              >
                Cancelar
              </button>
            )}
          </div>
        </header>

        <div 
          ref={scrollContainerRef} 
          className={cn(
            "flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-4 md:p-5 bg-muted/5",
            selectedPropertyIds.length > 0 && "pb-32 sm:pb-28"
          )}
        >
          {view === 'list' ? (
            <div className="max-w-7xl mx-auto space-y-4 md:space-y-5">
              {/* Universal Filter and Search Bar Component */}
              <PropertyFilterBar
                search={search}
                setSearch={setSearch}
                searchStreet={searchStreet}
                setSearchStreet={setSearchStreet}
                selectedNeighborhood={selectedNeighborhood}
                setSelectedNeighborhood={setSelectedNeighborhood}
                availableNeighborhoods={availableNeighborhoods}
                bedroomsFilter={bedroomsFilter}
                setBedroomsFilter={setBedroomsFilter}
                parkingFilter={parkingFilter}
                setParkingFilter={setParkingFilter}
                statusFilter={statusFilter}
                setStatusFilter={setStatusFilter}
                displayMinPrice={displayMinPrice}
                setDisplayMinPrice={setDisplayMinPrice}
                displayMaxPrice={displayMaxPrice}
                setDisplayMaxPrice={setDisplayMaxPrice}
                onlyFeaturedFilter={onlyFeaturedFilter}
                setOnlyFeaturedFilter={setOnlyFeaturedFilter}
                isFilterOpen={isFilterOpen}
                setIsFilterOpen={setIsFilterOpen}
                filterType={filterType}
                setFilterType={setFilterType}
                selectedFilterTags={selectedFilterTags}
                setSelectedFilterTags={setSelectedFilterTags}
                properties={properties}
                activeFiltersCount={activeFiltersCount}
                clearAllFilters={clearAllFilters}
                setPricePreset={setPricePreset}
                loading={loading && properties.length === 0}
              />

              {/* Top Navigation & Status Bar */}
              {properties.length > 0 ? (
                <PropertyPagination
                  currentPage={currentPage}
                  totalPages={totalPages}
                  pageSize={pageSize}
                  totalFiltered={filteredProperties.length}
                  totalCatalog={properties.length}
                  activeFiltersCount={activeFiltersCount}
                  onPageChange={handlePageChange}
                  onPageSizeChange={handlePageSizeChange}
                  onClearFilters={clearAllFilters}
                  variant="top"
                />
              ) : loading ? (
                <div className="flex items-center justify-between p-3 rounded-2xl bg-card/60 border border-border text-xs text-muted-foreground animate-pulse">
                  <div className="flex items-center gap-2">
                    <Loader2 className="w-3.5 h-3.5 text-primary animate-spin" />
                    <span className="font-semibold text-foreground">Sincronizando inventário completo de imóveis...</span>
                  </div>
                  <span className="text-[11px] font-mono">Aguarde um momento</span>
                </div>
              ) : null}

              {/* Properties Grid or Skeleton during Loading */}
              {loading && properties.length === 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4 sm:gap-5">
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
                    <div key={i} className="bg-card rounded-2xl border border-border overflow-hidden animate-pulse">
                      <div className="aspect-16/10 bg-muted/60" />
                      <div className="p-4 space-y-3">
                        <div className="h-4 bg-muted rounded w-3/4" />
                        <div className="h-3 bg-muted/60 rounded w-1/2" />
                        <div className="h-5 bg-muted rounded w-1/3 pt-2" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4 sm:gap-5">
                  <AnimatePresence>
                    {paginatedProperties.map((property) => (
                      <PropertyCard 
                        key={property.id} 
                        property={property} 
                        isHighlighted={property.id === highlightedPropertyId}
                        isSelected={selectedPropertyIds.includes(property.id)}
                        onToggleSelect={() => handleToggleSelectProperty(property.id)}
                        onViewDetails={() => setViewingProperty(property)}
                        onEdit={() => handleEdit(property)}
                        onDelete={() => setPropertyToDelete(property)}
                        onShowMap={() => setActiveMapProperty(property)}
                        onShare={() => setSharingProperty(property)}
                        onToggleFeatured={() => handleToggleFeatured(property)}
                        onCreateDeal={() => setPropertyForNewDeal(property)}
                      />
                    ))}
                  </AnimatePresence>
                </div>
              )}

              {/* Bottom Complete Pagination Suite */}
              {filteredProperties.length > 0 && (
                <PropertyPagination
                  currentPage={currentPage}
                  totalPages={totalPages}
                  pageSize={pageSize}
                  totalFiltered={filteredProperties.length}
                  totalCatalog={properties.length}
                  activeFiltersCount={activeFiltersCount}
                  onPageChange={handlePageChange}
                  onPageSizeChange={handlePageSizeChange}
                  onClearFilters={clearAllFilters}
                  variant="bottom"
                />
              )}

              {filteredProperties.length === 0 && !loading && (
                <div className="flex flex-col items-center justify-center py-16 px-4 text-center border border-dashed border-border rounded-2xl bg-card/40">
                  {fetchTimeoutReached ? (
                    <>
                      <AlertCircle className="w-10 h-10 text-amber-500 mb-3" />
                      <h3 className="text-base font-bold uppercase tracking-tight text-foreground">Tempo de resposta excedido</h3>
                      <p className="text-muted-foreground text-xs font-medium mt-1 max-w-md">
                        A consulta ao catálogo demorou mais que o esperado pelo volume de unidades. Clique abaixo para forçar a reconexão.
                      </p>
                      <button
                        type="button"
                        onClick={handleRetryFetch}
                        className="mt-4 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-bold shadow-sm hover:opacity-90 transition-all flex items-center gap-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Tentar Novamente</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <Home className="w-10 h-10 text-muted-foreground/30 mb-3" />
                      <h3 className="text-base font-bold uppercase tracking-tight">Nenhum imóvel encontrado</h3>
                      <p className="text-muted-foreground text-xs font-medium mt-1 max-w-md">
                        {activeFiltersCount > 0 
                          ? "Nenhum imóvel corresponde aos critérios de pesquisa e filtros selecionados. Tente ajustar a busca ou limpar os filtros."
                          : "Seu inventário de imóveis está vazio. Comece cadastrando sua primeira unidade."}
                      </p>
                      {activeFiltersCount > 0 && (
                        <button
                          type="button"
                          onClick={clearAllFilters}
                          className="mt-4 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-bold shadow-sm hover:opacity-90 transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Limpar todos os filtros ({activeFiltersCount})</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          ) : (
            <PropertyForm
              editingProperty={editingProperty}
              properties={properties}
              contacts={contacts}
              user={user}
              onCancel={() => {
                setView('list');
                setEditingProperty(null);
                requestAnimationFrame(() => {
                  if (scrollContainerRef.current) {
                    scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
                  }
                });
              }}
              onSuccess={(savedProperty?: Property) => {
                if (savedProperty) {
                  setProperties((prev) => {
                    const exists = prev.some((p) => p.id === savedProperty.id);
                    if (exists) {
                      return prev.map((p) => (p.id === savedProperty.id ? { ...p, ...savedProperty } : p));
                    }
                    return [savedProperty, ...prev];
                  });
                  setHighlightedPropertyId(savedProperty.id);
                  setTimeout(() => setHighlightedPropertyId(null), 4000);
                }
                setEditingProperty(null);
                setView('list');

                // Reseta a rolagem imediatamente para o topo para garantir visualização do 1º imóvel
                requestAnimationFrame(() => {
                  if (scrollContainerRef.current) {
                    scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
                  }
                });
              }}
            />
          )}
        </div>
      </main>

      {/* Map Modal */}
      <PropertyMapModal
        property={activeMapProperty}
        onClose={() => setActiveMapProperty(null)}
      />

      {/* WhatsApp Property Sheet Share Modal */}
      <PropertyShareModal
        property={sharingProperty}
        sharingText={sharingText}
        setSharingText={setSharingText}
        profile={profile}
        onClose={() => setSharingProperty(null)}
      />

      {/* Create Deal Directly From Property Modal */}
      <CreateDealFromPropertyModal
        isOpen={!!propertyForNewDeal}
        property={propertyForNewDeal}
        contacts={contacts}
        onClose={() => setPropertyForNewDeal(null)}
      />

      {/* Public Vitrine Share Modal */}
      <VitrineShareModal
        isOpen={isVitrineModalOpen}
        onClose={() => setIsVitrineModalOpen(false)}
        profile={profile}
      />

      {/* Property Full Details 360° Modal */}
      <PropertyDetailModal
        property={viewingProperty}
        isOpen={!!viewingProperty}
        onClose={() => setViewingProperty(null)}
        onEdit={() => {
          const p = viewingProperty;
          setViewingProperty(null);
          if (p) handleEdit(p);
        }}
        onDelete={() => {
          const p = viewingProperty;
          setViewingProperty(null);
          if (p) setPropertyToDelete(p);
        }}
        onShowMap={() => {
          const p = viewingProperty;
          setViewingProperty(null);
          if (p) setActiveMapProperty(p);
        }}
        onShare={() => {
          const p = viewingProperty;
          setViewingProperty(null);
          if (p) setSharingProperty(p);
        }}
        onCreateDeal={() => {
          const p = viewingProperty;
          setViewingProperty(null);
          if (p) setPropertyForNewDeal(p);
        }}
        onToggleFeatured={() => {
          if (viewingProperty) handleToggleFeatured(viewingProperty);
        }}
      />

      {/* Confirm Delete Modal */}
      <ConfirmDeleteModal
        isOpen={!!propertyToDelete}
        onClose={() => setPropertyToDelete(null)}
        onConfirm={confirmDeleteProperty}
        title="Excluir Imóvel"
        itemName={propertyToDelete ? `${propertyToDelete.title} - ${propertyToDelete.location}` : undefined}
        itemType="imóvel do catálogo"
        isDeleting={isDeletingProperty}
      />

      {/* Floating Curated Selection Action Dock */}
      <AnimatePresence>
        {selectedPropertyIds.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 30, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 30, scale: 0.95 }}
            transition={{ duration: 0.2 }}
            className="fixed bottom-6 right-4 sm:right-6 md:right-8 z-40 bg-zinc-950/95 dark:bg-zinc-950/95 backdrop-blur-md text-white border-2 border-amber-500/50 rounded-2xl p-2.5 px-4 shadow-2xl shadow-black/60 flex items-center gap-3 sm:gap-4 ring-2 ring-amber-500/20"
          >
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full bg-gradient-to-r from-amber-400 to-amber-500 text-amber-950 font-black text-xs flex items-center justify-center shadow-xs">
                {selectedPropertyIds.length}
              </span>
              <span className="text-xs sm:text-sm font-bold text-zinc-100">
                {selectedPropertyIds.length === 1 ? '1 imóvel selecionado' : `${selectedPropertyIds.length} imóveis selecionados`}
              </span>
            </div>

            <div className="h-5 w-px bg-zinc-800" />

            <button
              type="button"
              onClick={() => setIsCustomShowcaseModalOpen(true)}
              className="px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-zinc-950 font-black text-xs sm:text-sm flex items-center gap-1.5 shadow-md shadow-amber-500/25 active:scale-[0.98] transition-all cursor-pointer"
            >
              <Sparkles className="w-4 h-4 fill-zinc-950" />
              <span>Gerar Vitrine VIP</span>
            </button>

            <button
              type="button"
              onClick={() => setSelectedPropertyIds([])}
              className="text-xs text-zinc-400 hover:text-white px-2 py-1 transition-colors cursor-pointer"
              title="Limpar seleção"
            >
              Limpar
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Custom Curated Showcase Modal */}
      <CustomShowcaseModal
        isOpen={isCustomShowcaseModalOpen}
        onClose={() => setIsCustomShowcaseModalOpen(false)}
        selectedProperties={selectedPropertiesList}
        onRemoveProperty={(id) => setSelectedPropertyIds((prev) => prev.filter((pId) => pId !== id))}
        profile={profile}
      />
    </div>
  );
}
