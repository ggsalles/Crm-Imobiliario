/**
 * Motor de Aplicação de Marca d'Água em Imagens no Navegador (HTML5 Canvas)
 * Identidade visual dinâmica por imobiliária:
 * Texto limpo, sem caixa escura e sem ícone, aplicado diretamente sobre a foto.
 * Letras brancas translúcidas com sombreamento suave para contraste perfeito
 * tanto em áreas claras (paredes brancas, céu) quanto em áreas escuras (telhados, folhagens).
 */

export interface WatermarkOptions {
  companyName?: string;
  subtitle?: string;
  position?: 'center' | 'bottom-right' | 'bottom-left' | 'top-right';
  opacity?: number;
}

/**
 * Mapeamento de marca comercial oficial para imobiliárias cujo nome na marca d'água
 * difere do nome cadastrado no tenant (ex: Nando Imóveis -> Chiarelli IMÓVEIS).
 */
const TENANT_WATERMARK_OVERRIDES: Record<string, { companyName: string; subtitle: string }> = {
  'c177f8cd-71b6-4bdc-a26d-4d26af076b4f': {
    companyName: 'Chiarelli',
    subtitle: 'IMÓVEIS',
  },
};

/**
 * Deriva automaticamente o nome principal e subtítulo da marca d'água
 * a partir do tenantId / nome oficial da imobiliária (tenant) logada.
 */
export function deriveWatermarkBrand(
  tenantName?: string,
  tenantId?: string
): { companyName: string; subtitle: string } {
  const cleanId = (tenantId || '').trim().toLowerCase();
  if (cleanId && TENANT_WATERMARK_OVERRIDES[cleanId]) {
    return TENANT_WATERMARK_OVERRIDES[cleanId];
  }

  const clean = (tenantName || '').trim().replace(/\s+/g, ' ');
  if (!clean) {
    return { companyName: 'Sua Imobiliária', subtitle: 'IMÓVEIS' };
  }

  if (/^nando\b/i.test(clean)) {
    return { companyName: 'Chiarelli', subtitle: 'IMÓVEIS' };
  }

  const imoveisMatch = clean.match(/^(.+?)\s+(im[oó]veis)$/i);
  if (imoveisMatch && imoveisMatch[1].trim().length >= 2) {
    return {
      companyName: imoveisMatch[1].trim(),
      subtitle: 'IMÓVEIS',
    };
  }

  const imobMatch = clean.match(/^(.+?)\s+(imobili[aá]ria)$/i);
  if (imobMatch && imobMatch[1].trim().length >= 2) {
    return {
      companyName: imobMatch[1].trim(),
      subtitle: 'IMOBILIÁRIA',
    };
  }

  return {
    companyName: clean,
    subtitle: 'IMÓVEIS',
  };
}

/**
 * Desenha a marca d'água dinâmica da imobiliária no Canvas.
 */
function drawWatermark(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  options: WatermarkOptions = {}
) {
  const {
    companyName = 'Imobiliária',
    subtitle = '',
    position = 'center',
    opacity = 0.82
  } = options;

  const cleanCompany = companyName.trim() || 'Imobiliária';
  const cleanSubtitle = subtitle.trim();

  const minDim = Math.min(width, height);
  // Escala dinâmica proporcional à resolução original da foto
  const scale = Math.max(0.65, minDim / 800);

  let titleFontSize = Math.round(54 * scale);
  const subFontSize = Math.round(20 * scale);
  const lineGap = Math.round(12 * scale);

  ctx.save();
  ctx.globalAlpha = opacity;

  // Sombreamento sutil para garantir legibilidade sobre qualquer plano de fundo
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = Math.round(6 * scale);
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.round(2 * scale);

  const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Ajusta o tamanho da fonte automaticamente para nomes de imobiliárias mais longos
  const maxWidth = position === 'center' ? width * 0.82 : width * 0.45;
  ctx.font = `bold ${titleFontSize}px ${fontFamily}`;
  const measuredTitle = ctx.measureText(cleanCompany).width;
  if (measuredTitle > maxWidth && measuredTitle > 0) {
    titleFontSize = Math.max(16, Math.floor(titleFontSize * (maxWidth / measuredTitle)));
  }

  // Ponto central padrão
  let centerX = width / 2;
  let centerY = height / 2;

  const horizontalMargin = Math.max(Math.round(160 * scale), Math.round(Math.min(measuredTitle, maxWidth) / 2) + Math.round(28 * scale));

  if (position === 'bottom-right') {
    centerX = Math.max(width / 2, width - horizontalMargin);
    centerY = height - Math.round(90 * scale);
  } else if (position === 'bottom-left') {
    centerX = Math.min(width / 2, horizontalMargin);
    centerY = height - Math.round(90 * scale);
  } else if (position === 'top-right') {
    centerX = Math.max(width / 2, width - horizontalMargin);
    centerY = Math.round(90 * scale);
  }

  // 1. Linha principal: nome da marca/imobiliária
  ctx.font = `bold ${titleFontSize}px ${fontFamily}`;
  const titleY = cleanSubtitle
    ? centerY - Math.round((subFontSize + lineGap) / 2)
    : centerY;
  ctx.fillText(cleanCompany, centerX, titleY);

  // 2. Linha secundária opcional (ex: "IMÓVEIS", "IMOBILIÁRIA")
  if (cleanSubtitle) {
    ctx.font = `bold ${subFontSize}px ${fontFamily}`;
    const subY = titleY + Math.round(titleFontSize * 0.6) + lineGap;
    const subUpper = cleanSubtitle.toUpperCase();

    if ('letterSpacing' in ctx) {
      (ctx as any).letterSpacing = `${Math.round(5 * scale)}px`;
      ctx.fillText(subUpper, centerX, subY);
    } else {
      const spaced = subUpper.split('').join('  ');
      ctx.fillText(spaced, centerX, subY);
    }
  }

  ctx.restore();
}

/**
 * Aplica a marca d'água na imagem via Canvas e retorna um novo File processado
 */
export async function applyWatermarkToImage(
  file: File,
  options: WatermarkOptions = {}
): Promise<File> {
  if (typeof window === 'undefined' || !file.type.startsWith('image/')) {
    return file;
  }

  // Ignora arquivos que não são fotos (SVGs, GIFs)
  if (file.type === 'image/svg+xml' || file.type === 'image/gif') {
    return file;
  }

  return new Promise<File>((resolve) => {
    try {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          try {
            const width = img.naturalWidth || img.width;
            const height = img.naturalHeight || img.height;

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;

            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(file);
              return;
            }

            // 1. Desenha a foto original com alta nitidez
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, width, height);

            // 2. Aplica a marca d'água dinâmica da imobiliária
            drawWatermark(ctx, width, height, options);

            // 3. Exporta para blob/file com excelente qualidade (JPEG 92%)
            const mimeType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
            canvas.toBlob(
              (blob) => {
                if (!blob) {
                  resolve(file);
                  return;
                }

                const newFile = new File([blob], file.name, {
                  type: mimeType,
                  lastModified: Date.now(),
                });

                console.log(`[Watermark] Marca d'água "${options.companyName || 'Imobiliária'}" aplicada em "${file.name}"`);
                resolve(newFile);
              },
              mimeType,
              0.92
            );
          } catch (canvasErr) {
            console.warn('[Watermark] Falha ao renderizar marca dágua:', canvasErr);
            resolve(file);
          }
        };

        img.onerror = () => resolve(file);

        if (typeof e.target?.result === 'string') {
          img.src = e.target.result;
        } else {
          resolve(file);
        }
      };

      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    } catch (err) {
      console.warn('[Watermark] Erro geral:', err);
      resolve(file);
    }
  });
}
