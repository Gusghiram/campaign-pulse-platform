/**
 * ============================================================================
 * SERVERLESS API GATEWAY: Google Sheets + BigQuery + Gemini (100% Free Tier)
 * ============================================================================
 */
const CONFIG = {
  GCP_PROJECT_ID: 'taurocampaigns',
  BQ_DATASET: 'music_campaigns',
  SPREADSHEET_ID: '1yyri3E5ex6pk414kkal0yH--FqJSeQ8rQPynVOJYP8k', // Fallback if script is standalone
  USE_BIGQUERY_FOR_FACTS: true, // Automatically falls back to Hoja 1 / Streams if false
  GEMINI_MODEL: 'gemini-3.5-flash-lite',
  MAX_URLS_PER_CAMPAIGN_PROMPT: 5,
  MAX_CAMPAIGNS_WHEN_ALL: 3
};

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getSpreadsheet_() {
  return SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
}

function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = String(params.action || '').trim().toLowerCase();

  if (
    params.api === '1' ||
    action === 'ping' ||
    action === 'getdata' ||
    action === 'ai_insights' ||
    action === 'generateinsights'
  ) {
    return jsonResponse_(handleApiRequest_(params));
  }

  let htmlOutput;
  try {
    htmlOutput = HtmlService.createHtmlOutputFromFile('Index');
  } catch (err) {
    htmlOutput = HtmlService.createHtmlOutputFromFile('index');
  }

  return htmlOutput
    .setTitle('CampaignPulse | Music Label Intelligence')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function doPost(e) {
  let params = (e && e.parameter) ? Object.assign({}, e.parameter) : {};

  if (e && e.postData && e.postData.contents) {
    try {
      const body = JSON.parse(e.postData.contents);
      if (body && typeof body === 'object') {
        params = Object.assign(params, body);
      }
    } catch (parseErr) {
      return jsonResponse_({
        authorized: false,
        authError: false,
        errorType: 'BAD_REQUEST',
        success: false,
        message: 'Invalid JSON request body.'
      });
    }
  }

  return jsonResponse_(handleApiRequest_(params));
}

/**
 * Public RPC entry point for google.script.run when served inside Apps Script /exec
 */
function apiGateway(params) {
  return handleApiRequest_(params && typeof params === 'object' ? params : {});
}

function handleApiRequest_(params) {
  try {
    const action = String(params.action || '').trim().toLowerCase();

    // Unauthenticated health check: ?api=1&action=ping
    if (action === 'ping') {
      return {
        ok: true,
        authorized: true,
        status: 'online',
        timestamp: new Date().toISOString()
      };
    }

    const email = String(params.email || '').trim().toLowerCase();
    const password = (params.password !== undefined && params.password !== null)
      ? String(params.password)
      : '';

    // On-demand Gemini Insights endpoint
    if (action === 'ai_insights' || action === 'generateinsights') {
      const artistFilter = String(params.artist || '').trim();
      const campaignFilter = String(params.campaign || '').trim();
      const saveToSheet = String(params.save || '0') === '1';

      return generateGeminiInsightsForUser(
        email,
        password,
        artistFilter,
        campaignFilter,
        saveToSheet
      );
    }

    return getDashboardPayload(email, password);
  } catch (err) {
    return {
      success: false,
      authError: false,
      errorType: 'SERVER_ERROR',
      message: 'Server error: ' + (err && err.message ? err.message : String(err))
    };
  }
}

function normalizeArtist(name) {
  if (!name) return '';
  const raw = String(name).trim();
  const lower = raw.toLowerCase();
  if (lower === 'bellakath') return 'Bellakath';
  if (lower === 'jeyone' || lower === 'jey one') return 'Jey One';
  if (lower === 'kaia luna' || lower === 'kaia lana') return 'Kaia Lana';
  if (lower === 'brytiago') return 'Brytiago';
  return raw;
}

function normalizeCompany(company) {
  if (!company) return 'Independent / Agency';
  const c = String(company).trim().toLowerCase();
  if (c.includes('sony')) return 'Sony Music';
  if (c.includes('warner')) return 'Warner Music';
  if (c.includes('onerpm')) return 'ONErpm';
  if (c === 'se' || c.includes('seitrack')) return 'Seitrack';
  if (c.includes('solido')) return 'Solido Records';
  if (c.includes('bam')) return 'BAM Music';
  return String(company).trim();
}

function getFieldCI(rowObj, targetKey) {
  if (!rowObj) return undefined;
  const target = targetKey.toLowerCase();
  const foundKey = Object.keys(rowObj).find(k => k.trim().toLowerCase() === target);
  return foundKey !== undefined ? rowObj[foundKey] : undefined;
}

function validateGovernanceUser(govRows, email, password) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = (password !== undefined && password !== null)
    ? String(password).trim()
    : '';

  const userRows = govRows.filter(r => {
    const rowEmail = String(getFieldCI(r, 'email') || '').trim().toLowerCase();
    return rowEmail === cleanEmail;
  });

  if (!userRows.length) {
    return {
      authorized: false,
      message: 'Access denied: ' + cleanEmail + ' is not registered in the Governance tab.'
    };
  }

  const hasPasswordCol = govRows.some(r =>
    Object.keys(r).some(k => k.trim().toLowerCase() === 'password')
  );

  if (hasPasswordCol) {
    const validPassword = userRows.some(r => {
      const rawPwd = getFieldCI(r, 'password');
      return rawPwd !== undefined && rawPwd !== null && String(rawPwd).trim() === cleanPassword;
    });

    if (!validPassword) {
      return {
        authorized: false,
        message: 'Incorrect password.'
      };
    }
  }

  return { authorized: true, userRows };
}

function getDashboardPayload(emailInput, passwordInput) {
  const email = String(emailInput || '').trim().toLowerCase();
  const password = (passwordInput !== undefined && passwordInput !== null)
    ? String(passwordInput).trim()
    : '';

  if (!email) {
    return { authorized: false, authError: true, errorType: 'AUTH_ERROR', message: 'Please provide a valid email address.' };
  }
  if (!password) {
    return { authorized: false, authError: true, errorType: 'AUTH_ERROR', message: 'Please enter your password.' };
  }

  const govRows = getSheetObjects('Governance');
  const insightRows = getSheetObjects('Insights');

  const authCheck = validateGovernanceUser(govRows, email, password);
  if (!authCheck.authorized) {
    return {
      authorized: false,
      authError: true,
      errorType: 'AUTH_ERROR',
      message: authCheck.message
    };
  }

  const allowedArtistsSet = new Set();
  const allowedArtistsLowerSet = new Set();
  const companiesSet = new Set();
  let isAdmin = false;

  // PASS 1: Collect user's authorized companies & direct artists from validated rows
  authCheck.userRows.forEach(r => {
    const rawCompany = String(getFieldCI(r, 'company') || '').trim();
    if (rawCompany) {
      const normComp = normalizeCompany(rawCompany);
      companiesSet.add(normComp);
      const cLower = normComp.toLowerCase();
      if (cLower.includes('tauro') || cLower === 'admin' || cLower === 'all') {
        isAdmin = true;
      }
    }
    const directArt = normalizeArtist(getFieldCI(r, 'artist'));
    if (directArt) {
      allowedArtistsSet.add(directArt);
      allowedArtistsLowerSet.add(directArt.toLowerCase());
    }
  });

  // PASS 2: Collect all artists belonging to the user's company (if listed in Governance)
  govRows.forEach(r => {
    const rawCompany = String(getFieldCI(r, 'company') || '').trim();
    const normComp = rawCompany ? normalizeCompany(rawCompany) : '';

    if (isAdmin || (normComp && companiesSet.has(normComp))) {
      const art = normalizeArtist(getFieldCI(r, 'artist'));
      if (art) {
        allowedArtistsSet.add(art);
        allowedArtistsLowerSet.add(art.toLowerCase());
      }
    }
  });

  if (!isAdmin && allowedArtistsSet.size === 0) {
    return {
      authorized: false,
      authError: true,
      errorType: 'AUTH_ERROR',
      message: 'Access denied: No artists are assigned to your company in the Governance tab.'
    };
  }

  const allowedArtistsLower = Array.from(allowedArtistsLowerSet);

  let rrss = [];
  let streams = [];

  if (CONFIG.USE_BIGQUERY_FOR_FACTS && CONFIG.GCP_PROJECT_ID && CONFIG.GCP_PROJECT_ID !== 'YOUR_GCP_PROJECT_ID') {
    rrss = queryBigQueryRRSS(allowedArtistsLower, isAdmin).map(r => ({
      ...r,
      artist: normalizeArtist(r.artist)
    }));
    streams = queryBigQueryStreams(allowedArtistsLower, isAdmin).map(s => ({
      ...s,
      artist: normalizeArtist(s.artist)
    }));
  } else {
    rrss = getFallbackSheetRRSS(allowedArtistsLowerSet, isAdmin);
    streams = getFallbackSheetStreams(allowedArtistsLowerSet, isAdmin);
  }

  if (isAdmin) {
    rrss.forEach(r => {
      if (r.artist) {
        allowedArtistsSet.add(r.artist);
        allowedArtistsLowerSet.add(r.artist.toLowerCase());
      }
    });
    streams.forEach(s => {
      if (s.artist) {
        allowedArtistsSet.add(s.artist);
        allowedArtistsLowerSet.add(s.artist.toLowerCase());
      }
    });
  }

  const insights = insightRows
    .map(r => ({
      campaign: String(r['campaign'] || r['Campaign'] || '').trim(),
      artist: normalizeArtist(r['artist'] || r['Artist']),
      created_at: String(r['created_at'] || r['Date'] || '').slice(0, 10),
      insight: String(r['Insight'] || r['insight'] || '').trim()
    }))
    .filter(r => r.artist && (isAdmin || allowedArtistsLowerSet.has(r.artist.toLowerCase())));

  return {
    authorized: true,
    user: {
      email: email,
      companies: Array.from(companiesSet),
      allowedArtists: Array.from(allowedArtistsSet).sort()
    },
    rrss: rrss,
    streams: streams,
    insights: insights
  };
}

// ============================================================================
// ON-DEMAND GEMINI INSIGHTS ENGINE (BigQuery + GSheet Synthesis)
// ============================================================================

function generateGeminiInsightsForUser(email, password, artistFilter, campaignFilter, saveToSheet) {
  let baseData;
  try {
    baseData = getDashboardPayload(email, password);
  } catch (err) {
    return {
      success: false,
      authError: false,
      errorType: 'SERVER_ERROR',
      message: 'Error loading campaign data: ' + (err && err.message ? err.message : String(err))
    };
  }

  if (!baseData.authorized) {
    return baseData;
  }

  const targetArtist = normalizeArtist(artistFilter);
  const targetCampaign = String(campaignFilter || '').trim();

  const filteredRrss = baseData.rrss.filter(r =>
    (!targetArtist || targetArtist === 'ALL' || r.artist === targetArtist) &&
    (!targetCampaign || targetCampaign === 'ALL' || r.campaign === targetCampaign)
  );

  const filteredStreams = baseData.streams.filter(s =>
    (!targetArtist || targetArtist === 'ALL' || s.artist === targetArtist) &&
    (!targetCampaign || targetCampaign === 'ALL' || s.song === targetCampaign)
  );

  if (!filteredRrss.length && !filteredStreams.length) {
    return {
      authorized: true,
      success: false,
      errorType: 'NO_DATA',
      message: 'No RRSS or Spotify data found for the selected artist/campaign.'
    };
  }

  const cohorts = buildCampaignCohortsForAI_(filteredRrss, filteredStreams, baseData.insights || []);
  const generatedList = [];
  const errors = [];
  const todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');

  cohorts.slice(0, CONFIG.MAX_CAMPAIGNS_WHEN_ALL).forEach(cohort => {
    try {
      const insightText = callGeminiForCampaign_(cohort);
      const entry = {
        artist: cohort.artist,
        campaign: cohort.campaign,
        created_at: todayStr,
        insight: insightText
      };
      generatedList.push(entry);

      if (saveToSheet) {
        try {
          saveInsightToSheet_(entry.artist, entry.campaign, entry.created_at, entry.insight);
        } catch (saveErr) {
          errors.push({
            artist: cohort.artist,
            campaign: cohort.campaign,
            error: 'Could not save to Insights sheet: ' + (saveErr && saveErr.message ? saveErr.message : String(saveErr))
          });
        }
      }
    } catch (err) {
      errors.push({
        artist: cohort.artist,
        campaign: cohort.campaign,
        error: err && err.message ? err.message : String(err)
      });
    }
  });

  if (!generatedList.length) {
    return {
      authorized: true,
      success: false,
      errorType: 'GEMINI_ERROR',
      message: errors.map(e => `${e.artist} · ${e.campaign}: ${e.error}`).join('\n') || 'Gemini did not return any insights.'
    };
  }

  return {
    authorized: true,
    success: true,
    generatedInsights: generatedList,
    warnings: errors
  };
}

function buildCampaignCohortsForAI_(rrssRows, streamRows, sheetInsights) {
  const map = new Map();

  rrssRows.forEach(r => {
    const artist = r.artist || 'Unknown Artist';
    const campaign = r.campaign || 'General Campaign';
    const key = `${artist}|||${campaign}`;
    if (!map.has(key)) {
      map.set(key, { artist, campaign, postsByUrl: new Map(), streams: [] });
    }
    const cohort = map.get(key);
    const urlKey = r.url || `${r.platform}-${r.created_at}-${Math.random()}`;
    const existing = cohort.postsByUrl.get(urlKey);

    if (!existing || (Number(r.views) || 0) >= existing.views) {
      cohort.postsByUrl.set(urlKey, {
        platform: r.platform || 'Other',
        platformRaw: r.platformRaw || r.platform || 'Other',
        url: r.url || '',
        views: Number(r.views) || 0,
        likes: Number(r.likes) || 0,
        comments: Number(r.comments) || 0,
        shares: (Number(r.shares) || 0) + (Number(r.bookmarks) || 0) + (Number(r.favorites) || 0),
        interactions: Number(r.interactions) || 0
      });
    }
  });

  streamRows.forEach(s => {
    const artist = s.artist || 'Unknown Artist';
    const campaign = s.song || 'General Track';
    const key = `${artist}|||${campaign}`;
    if (!map.has(key)) {
      map.set(key, { artist, campaign, postsByUrl: new Map(), streams: [] });
    }
    map.get(key).streams.push(s);
  });

  return Array.from(map.values()).map(c => {
    const sortedPosts = Array.from(c.postsByUrl.values())
      .sort((a, b) => b.views - a.views);

    const totalViews = sortedPosts.reduce((sum, p) => sum + p.views, 0);
    const totalInteractions = sortedPosts.reduce((sum, p) => sum + p.interactions, 0);
    const totalSharesSaves = sortedPosts.reduce((sum, p) => sum + p.shares, 0);
    const avgER = totalViews > 0 ? ((totalInteractions / totalViews) * 100).toFixed(2) : '0.00';
    const saveShareRate = totalViews > 0 ? ((totalSharesSaves / totalViews) * 100).toFixed(2) : '0.00';

    const platMap = new Map();
    sortedPosts.forEach(p => {
      const platName = p.platform || 'Other';
      if (!platMap.has(platName)) {
        platMap.set(platName, { platform: platName, posts: 0, views: 0, interactions: 0, sharesSaves: 0 });
      }
      const agg = platMap.get(platName);
      agg.posts += 1;
      agg.views += p.views;
      agg.interactions += p.interactions;
      agg.sharesSaves += p.shares;
    });

    const platformBreakdown = Array.from(platMap.values())
      .sort((a, b) => b.views - a.views)
      .map(pl => ({
        ...pl,
        viewSharePct: totalViews > 0 ? ((pl.views / totalViews) * 100).toFixed(1) : '0.0',
        erPct: pl.views > 0 ? ((pl.interactions / pl.views) * 100).toFixed(2) : '0.00',
        viralityPct: pl.views > 0 ? ((pl.sharesSaves / pl.views) * 100).toFixed(2) : '0.00'
      }));

    const sortedStreams = c.streams.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    const firstStream = sortedStreams.length ? sortedStreams[0] : null;
    const latestStream = sortedStreams.length ? sortedStreams[sortedStreams.length - 1] : null;
    const peakDaily = sortedStreams.reduce((max, s) => Math.max(max, Number(s.streams) || 0), 0);
    const dailyGrowthPct = (firstStream && latestStream && sortedStreams.length > 1 && firstStream.streams > 0)
      ? (((latestStream.streams - firstStream.streams) / firstStream.streams) * 100).toFixed(1)
      : null;

    const artistLower = c.artist.toLowerCase();
    const campaignLower = c.campaign.toLowerCase();
    const artistSheetInsights = (sheetInsights || [])
      .filter(i => i.artist && i.artist.toLowerCase() === artistLower && i.insight)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

    const currentCampaignInsights = artistSheetInsights
      .filter(i => i.campaign && i.campaign.toLowerCase() === campaignLower)
      .slice(0, 5);

    const pastArtistInsights = artistSheetInsights
      .filter(i => !i.campaign || i.campaign.toLowerCase() !== campaignLower)
      .slice(0, 4);

    return {
      artist: c.artist,
      campaign: c.campaign,
      totalUniquePosts: sortedPosts.length,
      totalViews,
      totalInteractions,
      totalSharesSaves,
      avgER,
      saveShareRate,
      platformBreakdown,
      topPosts: sortedPosts.slice(0, CONFIG.MAX_URLS_PER_CAMPAIGN_PROMPT),
      streamSummary: latestStream
        ? {
            firstDate: firstStream.date,
            latestDate: latestStream.date,
            latestDailyStreams: latestStream.streams,
            accumulatedStreams: latestStream.accumulated_streams,
            peakDailyStreams: peakDaily,
            dailyGrowthPct: dailyGrowthPct
          }
        : null,
      currentCampaignInsights,
      pastArtistInsights
    };
  });
}

function callGeminiForCampaign_(cohort) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY in Apps Script Project Settings -> Script Properties.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.GEMINI_MODEL}:generateContent`;

  const platformBlock = cohort.platformBreakdown.length
    ? cohort.platformBreakdown.map(pl =>
        `- ${pl.platform}: ${pl.posts} publicación(es) | ${pl.views.toLocaleString()} vistas (${pl.viewSharePct}% de participación) | ER: ${pl.erPct}% | Tasa de guardados/compartidos: ${pl.viralityPct}%`
      ).join('\n')
    : 'No hay desglose por plataforma disponible.';

  const topUrlsBlock = cohort.topPosts.length
    ? cohort.topPosts.map((p, i) => {
        const er = p.views > 0 ? ((p.interactions / p.views) * 100).toFixed(2) + '%' : '0%';
        return `${i + 1}. [${p.platformRaw}] ${p.url || '(sin URL)'} — Vistas: ${p.views.toLocaleString()}, Likes: ${p.likes.toLocaleString()}, Comentarios: ${p.comments.toLocaleString()}, Compartidos/Guardados: ${p.shares.toLocaleString()}, ER: ${er}`;
      }).join('\n')
    : 'Aún no hay URLs de publicaciones registradas.';

  const streamBlock = cohort.streamSummary
    ? `Periodo: ${cohort.streamSummary.firstDate} a ${cohort.streamSummary.latestDate} | Últimos streams diarios: ${Number(cohort.streamSummary.latestDailyStreams || 0).toLocaleString()} | Pico diario de streams: ${Number(cohort.streamSummary.peakDailyStreams || 0).toLocaleString()} | Streams acumulados: ${Number(cohort.streamSummary.accumulatedStreams || 0).toLocaleString()}${cohort.streamSummary.dailyGrowthPct !== null ? ` | Variación de velocidad diaria: ${Number(cohort.streamSummary.dailyGrowthPct) >= 0 ? '+' : ''}${cohort.streamSummary.dailyGrowthPct}%` : ''}`
    : 'Aún no hay registros de streaming en Spotify.';

  const currentSheetBlock = cohort.currentCampaignInsights.length
    ? cohort.currentCampaignInsights.map(i => `[${i.created_at || 'Sin fecha'}] ${i.insight}`).join('\n')
    : 'Aún no hay notas registradas para esta campaña específica.';

  const pastSheetBlock = cohort.pastArtistInsights.length
    ? cohort.pastArtistInsights.map(i => `[${i.campaign || 'Campaña anterior'} — ${i.created_at || 'Sin fecha'}] ${i.insight}`).join('\n')
    : 'Aún no hay aprendizajes registrados de otras campañas de este artista.';

  const prompt = `
Eres un Director Senior de Marketing Musical, Estrategia de Audiencias e Inteligencia de Streaming asesorando a un sello discográfico. Responde íntegramente en español profesional y ejecutivo.

ARTISTA: ${cohort.artist}
CAMPAÑA / CANCIÓN: ${cohort.campaign}

=== 1. RENDIMIENTO EN REDES SOCIALES (RRSS) ===
- Publicaciones únicas rastreadas: ${cohort.totalUniquePosts}
- Vistas totales: ${cohort.totalViews.toLocaleString()}
- Interacciones totales: ${cohort.totalInteractions.toLocaleString()}
- Tasa de engagement general (ER): ${cohort.avgER}%
- Tasa general de viralidad (guardados/compartidos): ${cohort.saveShareRate}%

DESGLOSE POR PLATAFORMA:
${platformBlock}

URLS DE PUBLICACIONES CON MEJOR RENDIMIENTO:
${topUrlsBlock}

=== 2. RENDIMIENTO DE STREAMING EN SPOTIFY ===
${streamBlock}

=== 3. HISTORIAL DE INSIGHTS Y NOTAS DE CAMPAÑA ===
Notas de la campaña actual:
${currentSheetBlock}

Aprendizajes de campañas anteriores del artista:
${pastSheetBlock}

INSTRUCCIONES:
1. Sintetiza TANTO los datos cuantitativos de rendimiento (plataformas RRSS, tasas de viralidad, URLs, streams en Spotify) COMO los insights cualitativos históricos anteriores. NO repitas ni copies literalmente las notas previas: úsalas como línea base para validar tendencias, detectar cambios y generar NUEVOS insights incrementales. No menciones herramientas internas como "BigQuery" o "Google Sheets" en tu respuesta; refiérete de forma natural al rendimiento en RRSS, los datos de streaming y los aprendizajes de campañas previas.
2. Usa el contexto de URLs para analizar el contenido públicamente accesible de los enlaces proporcionados (por ejemplo, videos o Shorts de YouTube). Si una red social bloquea el acceso directo a la URL, apóyate estrictamente en las métricas y el contexto histórico provistos.
3. Entrega un plan estratégico ejecutivo y accionable con formato estricto de 5 viñetas usando la sintaxis "• **Título:**" (sin encabezados markdown "#" y sin texto introductorio ni de cierre):
  • **Hallazgos clave:** Descubrimientos nuevos al cruzar el rendimiento en RRSS y streams con los aprendizajes previos (qué está acelerando, estancándose o desviándose de benchmarks anteriores).
  • **Tipos de publicación y ángulos creativos recomendados:** Formatos de contenido específicos, ganchos (hooks), duración de video y mezcla de UGC vs. contenido oficial a priorizar según el ER y las señales de guardados/compartidos por plataforma.
  • **Estrategia y despliegue para futuras campañas:** Estructura táctica por fases (pre-save/tease, olas de seeding con creadores y embudo multicanal de video corto hacia conversión en Spotify).
  • **Segmentación de audiencia y targeting:** Perfiles de audiencia de alta intención, pools de retargeting por comportamiento (por ejemplo, cohortes de altos guardados frente a vistas pasivas) y segmentos demográficos o de intereses específicos por plataforma para próximas campañas.
  • **Palancas estratégicas adicionales (KPIs y pruebas):** Pruebas A/B concretas, ajustes de cadencia de publicación y metas de KPIs para el siguiente ciclo de campaña.
`.trim();

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    tools: [
      { url_context: {} }
    ],
    generationConfig: {
      temperature: 0.45,
      maxOutputTokens: 1600
    }
  };

  const sendRequest_ = (reqPayload) => {
    const options = {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-goog-api-key': apiKey
      },
      payload: JSON.stringify(reqPayload),
      muteHttpExceptions: true
    };
    const response = UrlFetchApp.fetch(endpoint, options);
    const code = response.getResponseCode();
    const raw = response.getContentText();
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      throw new Error(`Gemini API Error (${code}): Non-JSON response: ${raw.slice(0, 200)}`);
    }
    return { statusCode: code, rawText: raw, body: parsed };
  };

  let res = sendRequest_(payload);

  // Fallback cleanly without url_context tool if rejected by model configuration
  if (
    res.statusCode === 400 &&
    /url_context|tool/i.test((res.body.error && res.body.error.message) || res.rawText)
  ) {
    res = sendRequest_({
      contents: payload.contents,
      generationConfig: payload.generationConfig
    });
  }

  const { statusCode, rawText, body } = res;

  if (statusCode !== 200) {
    const errMsg = (body.error && body.error.message) ? body.error.message : rawText;
    throw new Error(`Gemini API Error (${statusCode}): ${errMsg}`);
  }

  const candidate = body.candidates && body.candidates[0];
  const parts = candidate && candidate.content && candidate.content.parts ? candidate.content.parts : [];
  const textOutput = parts.map(p => p.text || '').join('').trim();

  return textOutput || 'No se generó ningún insight.';
}

function saveInsightToSheet_(artist, campaign, createdAt, insightText) {
  const ss = getSpreadsheet_();
  const sheet = ss.getSheets().find(s => s.getName().trim().toLowerCase() === 'insights');
  if (!sheet || sheet.getLastColumn() < 1) return;

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const newRow = headers.map(h => {
    const key = String(h).trim().toLowerCase();
    if (key === 'artist' || key === 'artista') return artist;
    if (key === 'campaign' || key === 'campaña' || key === 'song') return campaign;
    if (key === 'created_at' || key === 'date' || key === 'fecha') return createdAt;
    if (key === 'insight' || key === 'insights') return insightText;
    return '';
  });

  sheet.appendRow(newRow);
}

// ============================================================================
// BIGQUERY & GOOGLE SHEETS DATA LAYER
// ============================================================================

function queryBigQueryRRSS(allowedArtistsLower, isAdmin) {
  const whereClause = isAdmin ? '' : 'WHERE LOWER(TRIM(artist)) IN UNNEST(@artists)';
  const sql = `
    SELECT
      CAST(snapshot_date AS STRING) AS created_at,
      platform,
      platform_raw AS platformRaw,
      url,
      likes,
      all_reactions,
      comments,
      shares,
      favorites,
      views,
      repost,
      reply,
      bookmarks,
      interactions,
      campaign,
      artist,
      is_latest_snapshot,
      delta_views
    FROM \`${CONFIG.GCP_PROJECT_ID}.${CONFIG.BQ_DATASET}.vw_rrss_enriched\`
    ${whereClause}
    ORDER BY snapshot_date DESC, views DESC
  `;
  return isAdmin ? runBigQueryNoParams(sql) : runBigQueryArrayParam(sql, 'artists', allowedArtistsLower);
}

function queryBigQueryStreams(allowedArtistsLower, isAdmin) {
  const whereClause = isAdmin ? '' : 'WHERE LOWER(TRIM(artist)) IN UNNEST(@artists)';
  const sql = `
    SELECT
      CAST(stream_date AS STRING) AS date,
      artist,
      song,
      MAX(daily_streams) AS streams,
      MAX(accumulated_streams) AS accumulated_streams
    FROM \`${CONFIG.GCP_PROJECT_ID}.${CONFIG.BQ_DATASET}.fact_streams_daily\`
    ${whereClause}
    GROUP BY stream_date, artist, song
    ORDER BY stream_date ASC
  `;
  return isAdmin ? runBigQueryNoParams(sql) : runBigQueryArrayParam(sql, 'artists', allowedArtistsLower);
}

function runBigQueryArrayParam(sql, paramName, values) {
  const request = {
    query: sql,
    useLegacySql: false,
    parameterMode: 'NAMED',
    queryParameters: [{
      name: paramName,
      parameterType: { type: 'ARRAY', arrayType: { type: 'STRING' } },
      parameterValue: { arrayValues: values.map(v => ({ value: v })) }
    }]
  };
  return executeBigQueryRequest(request);
}

function runBigQueryNoParams(sql) {
  const request = {
    query: sql,
    useLegacySql: false
  };
  return executeBigQueryRequest(request);
}

function executeBigQueryRequest(request) {
  const queryResults = BigQuery.Jobs.query(request, CONFIG.GCP_PROJECT_ID);
  const jobId = queryResults.jobReference.jobId;
  let rows = queryResults.rows || [];
  let pageToken = queryResults.pageToken;
  while (pageToken) {
    const nextRes = BigQuery.Jobs.getQueryResults(CONFIG.GCP_PROJECT_ID, jobId, { pageToken: pageToken });
    if (nextRes.rows) rows = rows.concat(nextRes.rows);
    pageToken = nextRes.pageToken;
  }
  const fields = queryResults.schema ? queryResults.schema.fields : [];
  return rows.map(row => {
    const obj = {};
    row.f.forEach((col, i) => {
      const field = fields[i];
      const val = col.v;
      if (val === null || val === undefined) {
        obj[field.name] = null;
      } else if (field.type === 'INTEGER' || field.type === 'FLOAT' || field.type === 'NUMERIC') {
        obj[field.name] = Number(val);
      } else if (field.type === 'BOOLEAN') {
        obj[field.name] = (val === 'true' || val === true);
      } else {
        obj[field.name] = String(val);
      }
    });
    return obj;
  });
}

function getSheetObjects(sheetName) {
  const ss = getSpreadsheet_();
  const target = sheetName.trim().toLowerCase();
  const sheet = ss.getSheets().find(s => s.getName().trim().toLowerCase() === target);
  if (!sheet) return [];
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const headers = data[0].map(h => String(h).trim());
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (row.every(c => c === '' || c === null)) continue;
    const obj = {};
    headers.forEach((h, idx) => {
      let val = row[idx];
      if (val instanceof Date) {
        val = Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
      }
      obj[h] = val;
    });
    out.push(obj);
  }
  return out;
}

function getFallbackSheetRRSS(allowedArtistsLowerSet, isAdmin) {
  return getSheetObjects('Hoja 1')
    .map(r => {
      const likes = Number(r['likes']) || 0;
      const comments = Number(r['comments']) || 0;
      const shares = Number(r['shares']) || 0;
      const favorites = Number(r['favorites']) || 0;
      const bookmarks = Number(r['bookmarks']) || 0;
      const repost = Number(r['repost']) || 0;
      const reply = Number(r['reply']) || 0;
      const all_reactions = Number(r['all_reactions']) || 0;
      const views = Number(r['views']) || 0;
      const rawPlat = String(r['platform'] || '').trim();
      const pLower = rawPlat.toLowerCase();
      const platform = pLower.includes('tiktok') ? 'TikTok'
        : pLower.includes('instagram') ? 'Instagram'
        : pLower.includes('youtube') ? 'YouTube'
        : pLower.includes('facebook') ? 'Facebook'
        : pLower === 'x' ? 'X' : rawPlat;
      return {
        created_at: String(r['created_at'] || '').slice(0, 10),
        platform: platform,
        platformRaw: rawPlat,
        url: String(r['url'] || '').trim(),
        likes: likes,
        all_reactions: all_reactions,
        comments: comments,
        shares: shares,
        favorites: favorites,
        views: views,
        repost: repost,
        reply: reply,
        bookmarks: bookmarks,
        interactions: likes + comments + shares + favorites + bookmarks + repost + reply + all_reactions,
        campaign: String(r['campaign'] || '').trim(),
        artist: normalizeArtist(r['artist'])
      };
    })
    .filter(r => r.artist && (isAdmin || allowedArtistsLowerSet.has(r.artist.toLowerCase())));
}

function getFallbackSheetStreams(allowedArtistsLowerSet, isAdmin) {
  const map = new Map();
  getSheetObjects('Streams').forEach(r => {
    const artist = normalizeArtist(r['Artist']);
    if (!artist || (!isAdmin && !allowedArtistsLowerSet.has(artist.toLowerCase()))) return;
    const song = String(r['Song'] || '').trim();
    const date = String(r['Date'] || '').slice(0, 10);
    const streams = Number(r['Streams']) || 0;
    const accumulated_streams = Number(r['Accumulated Streams']) || 0;
    const key = artist + '||' + song + '||' + date;

    if (!map.has(key) || accumulated_streams > map.get(key).accumulated_streams) {
      map.set(key, {
        date: date,
        artist: artist,
        song: song,
        streams: streams,
        accumulated_streams: accumulated_streams
      });
    }
  });

  return Array.from(map.values()).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
}
