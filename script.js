/* =========================================
   BECOLOG — SCRIPT PRINCIPAL (Firestore)
   Firebase Authentication + Firestore
   Coleções e campos idênticos às tabelas:

   empresa          → EMPRESA
   entregador       → ENTREGADOR
   entrega          → ENTREGA
   historico_status → HISTORICO_STATUS
   chat_mensagens   → MENSAGENS DO CHAT

   Obs.: senha_hash não é gravada — a senha fica no
   Firebase Authentication. Os ids (id_empresa etc.)
   guardam o uid / id do documento (texto), pois o
   Firestore não tem AUTO_INCREMENT.
========================================= */

// =====================================
// COLEÇÕES
// =====================================

const COL = {
    empresa: 'empresa',
    entregador: 'entregador',
    entrega: 'entrega',
    historico: 'historico_status',
    chat: 'chat_mensagens',
    unicos: 'unicos' // trava de UNIQUE para cnpj / cpf
};

// Valores dos campos ENUM de ENTREGA
const STATUS_ENTREGA = ['pendente', 'aceita', 'em_andamento', 'concluida', 'cancelada'];
const TIPOS_VEICULO = ['moto', 'carro', 'bicicleta', 'van'];

// =====================================
// VARIÁVEIS GLOBAIS
// =====================================

let currentRole = 'vendor';   // 'vendor' = empresa | 'driver' = entregador
let registerRole = 'vendor';

let currentUser = null;       // usuário do Firebase Auth
let currentUserData = null;   // documento de empresa / entregador

let unsubscribeDeliveries = [];

let entregasEmpresaAtuais = [];
let entregaAcompanhamentoId = null;

let entregasMotoristaAtuais = [];
let chatEntregaAtivaId = null;
let unsubscribeChat = null;
let chatRenderToken = 0;
let chatEnviando = false;

const miniMapsInstances = new Map();
const geocodeCache = new Map();
const rotaCache = new Map();
const perfilCache = new Map();

let previewMap = null;

let authStateInitialized = false;
let authBloqueado = false; // ignora o listener durante login/cadastro
let trackingRenderToken = 0;
let historicoRenderToken = 0;
let enriquecimentoToken = 0;

let geocodeQueue = Promise.resolve();
let ultimaConsultaGeocode = 0;

let timerPreviewPreco = null;
let precoPreviewToken = 0;

let deliveryActionPending = false;

const INTERVALO_GEOCODE = 1200;

// =====================================
// CONFIGURAÇÃO DE PREÇOS
// =====================================

const PRECO_CONFIG = {
    taxaBase: 6.00,
    valorPorKm: 2.20,
    valorMinimo: 8.50
};

// =====================================
// UTILITÁRIOS
// =====================================

function elemento(id) {
    return document.getElementById(id);
}

function usuarioAutenticado() {
    return Boolean(
        currentUser &&
        auth.currentUser &&
        currentUser.uid === auth.currentUser.uid
    );
}

function anunciarLeitorTela(mensagem) {
    const announcer = elemento('sr-announcer');
    if (!announcer) return;

    announcer.textContent = '';

    setTimeout(() => {
        announcer.textContent = mensagem;
    }, 50);
}

function exibirFeedback(containerId, mensagem, tipo = 'error') {
    const el = elemento(containerId);
    if (!el) return;

    el.textContent = mensagem;
    el.className = `feedback-banner ${tipo}`;
    el.hidden = false;

    anunciarLeitorTela(mensagem);
}

function limparFeedback(containerId) {
    const el = elemento(containerId);
    if (!el) return;

    el.textContent = '';
    el.hidden = true;
}

function marcarCampoInvalido(campoId, invalido) {
    const campo = elemento(campoId);
    if (!campo) return;

    if (invalido) {
        campo.setAttribute('aria-invalid', 'true');
    } else {
        campo.removeAttribute('aria-invalid');
    }
}

function limparErrosCampos(ids) {
    ids.forEach(id => marcarCampoInvalido(id, false));
}

function escaparHTML(valor) {
    return String(valor ?? '').replace(/[&<>"']/g, caractere => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[caractere]);
}

// Aceita Timestamp do Firestore, Date ou string
function paraData(valor) {
    if (!valor) return null;

    if (typeof valor.toDate === 'function') return valor.toDate();
    if (valor instanceof Date) return valor;

    const data = new Date(valor);
    return Number.isNaN(data.getTime()) ? null : data;
}

function obterData(valor) {
    const data = paraData(valor);
    return data ? data.toLocaleString('pt-BR') : 'Data não disponível';
}

function obterMilissegundos(valor) {
    return paraData(valor)?.getTime() || 0;
}

function normalizarStatus(status) {
    return String(status || '')
        .trim()
        .toLowerCase()
        .replaceAll(' ', '_');
}

function formatarStatus(status) {
    const estados = {
        pendente: 'Aguardando entregador',
        aceita: 'Aceita',
        em_andamento: 'Em trânsito',
        concluida: 'Concluída',
        cancelada: 'Cancelada'
    };

    return estados[normalizarStatus(status)] || status || 'Indefinido';
}

function nomeUsuario() {
    return currentUserData?.nome ||
        currentUser?.displayName ||
        currentUser?.email ||
        'Usuário';
}

function pararListener(listener) {
    if (typeof listener === 'function') {
        listener();
    }
}

function isEntregaEmAndamento(status) {
    const st = normalizarStatus(status);
    return st !== 'concluida' && st !== 'cancelada';
}

function formatarMoedaBR(valor) {
    return Number(valor || 0).toLocaleString('pt-BR', {
        style: 'currency',
        currency: 'BRL'
    });
}

function somenteDigitos(valor) {
    return String(valor || '').replace(/\D/g, '');
}

function rotuloEntrega(entrega) {
    return `#${String(entrega.id_entrega || '').slice(0, 6).toUpperCase()}`;
}

function timestampServidor() {
    return firebase.firestore.FieldValue.serverTimestamp();
}

// =====================================
// PERFIS (coleções empresa / entregador)
// =====================================

async function carregarPerfil(uid) {
    const [empresaSnap, entregadorSnap] = await Promise.all([
        db.collection(COL.empresa).doc(uid).get(),
        db.collection(COL.entregador).doc(uid).get()
    ]);

    if (empresaSnap.exists) {
        return { role: 'vendor', data: { id_empresa: empresaSnap.id, ...empresaSnap.data() } };
    }

    if (entregadorSnap.exists) {
        return { role: 'driver', data: { id_entregador: entregadorSnap.id, ...entregadorSnap.data() } };
    }

    return null;
}

async function obterPerfilPublico(colecao, id) {
    if (!id) return null;

    const chave = `${colecao}/${id}`;

    if (perfilCache.has(chave)) return perfilCache.get(chave);

    try {
        const snap = await db.collection(colecao).doc(id).get();
        const dados = snap.exists ? snap.data() : null;

        perfilCache.set(chave, dados);

        return dados;

    } catch (error) {
        console.warn('Não foi possível ler o perfil:', chave, error);
        return null;
    }
}

// Acrescenta nome/telefone de quem está do outro lado da entrega
async function enriquecerEntregas(lista) {
    await Promise.all(lista.map(async entrega => {
        const [empresa, entregador] = await Promise.all([
            currentRole === 'driver'
                ? obterPerfilPublico(COL.empresa, entrega.id_empresa)
                : Promise.resolve(currentUserData),
            entrega.id_entregador
                ? obterPerfilPublico(COL.entregador, entrega.id_entregador)
                : Promise.resolve(null)
        ]);

        entrega.empresa_nome = empresa?.nome || '';
        entrega.entregador_nome = entregador?.nome || '';
        entrega.entregador_telefone = entregador?.telefone || '';
    }));

    return lista;
}

// =====================================
// CEP (ViaCEP)
// =====================================

const cepCache = new Map();
const cepDados = { pickup: null, delivery: null };

function formatarCEP(valor) {
    const d = somenteDigitos(valor).slice(0, 8);
    return d.length > 5 ? `${d.slice(0, 5)}-${d.slice(5)}` : d;
}

async function consultarCEP(cep) {
    const digitos = somenteDigitos(cep);

    if (digitos.length !== 8) return null;
    if (cepCache.has(digitos)) return cepCache.get(digitos);

    const resposta = await fetch(`https://viacep.com.br/ws/${digitos}/json/`);

    if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);

    const dados = await resposta.json();

    if (dados.erro) return null;

    cepCache.set(digitos, dados);

    return dados;
}

function montarEnderecoPorCEP(prefixo) {
    const dados = cepDados[prefixo];
    if (!dados) return '';

    const numero = elemento(`${prefixo}-number`)?.value.trim() || '';

    const rua = [dados.logradouro, numero].filter(Boolean).join(', ');

    const partes = [
        rua,
        dados.bairro,
        [dados.localidade, dados.uf].filter(Boolean).join(' - ')
    ].filter(Boolean);

    return partes.join(', ');
}

function atualizarEnderecoDoCEP(prefixo) {
    const campo = elemento(`${prefixo}-address`);
    if (campo) campo.value = montarEnderecoPorCEP(prefixo);
}

function statusCEP(prefixo, mensagem) {
    const el = elemento(`${prefixo}-cep-status`);
    if (el) el.textContent = mensagem;
}

async function tratarCEP(prefixo) {
    const campo = elemento(`${prefixo}-cep`);
    if (!campo) return;

    campo.value = formatarCEP(campo.value);
    marcarCampoInvalido(`${prefixo}-cep`, false);

    const digitos = somenteDigitos(campo.value);

    cepDados[prefixo] = null;
    atualizarEnderecoDoCEP(prefixo);

    if (digitos.length < 8) {
        statusCEP(prefixo, '');
        atualizarPreviaPreco();
        return;
    }

    statusCEP(prefixo, 'Buscando CEP...');

    try {
        const dados = await consultarCEP(digitos);

        if (somenteDigitos(campo.value) !== digitos) return;

        if (!dados) {
            marcarCampoInvalido(`${prefixo}-cep`, true);
            statusCEP(prefixo, 'CEP não encontrado.');
            atualizarPreviaPreco();
            return;
        }

        cepDados[prefixo] = dados;
        atualizarEnderecoDoCEP(prefixo);

        statusCEP(
            prefixo,
            [dados.logradouro, dados.bairro, `${dados.localidade} - ${dados.uf}`]
                .filter(Boolean).join(', ')
        );

        atualizarPreviaPreco();

    } catch (error) {
        console.error('Erro ao consultar CEP:', error);
        statusCEP(prefixo, 'Não foi possível consultar o CEP. Verifique a conexão.');
    }
}

// =====================================
// ROTA REAL (OSRM)
// =====================================

async function consultarRotaOSRM(origem, destino) {
    const chave = `${origem.join(',')}|${destino.join(',')}`;

    if (rotaCache.has(chave)) return rotaCache.get(chave);

    const [lat1, lon1] = origem;
    const [lat2, lon2] = destino;

    const url =
        `https://router.project-osrm.org/route/v1/driving/` +
        `${lon1},${lat1};${lon2},${lat2}` +
        `?overview=full&geometries=geojson&alternatives=false&steps=false`;

    const resposta = await fetch(url);

    if (!resposta.ok) {
        throw new Error(`Erro ao consultar rota: HTTP ${resposta.status}`);
    }

    const dados = await resposta.json();

    if (
        dados.code !== 'Ok' ||
        !Array.isArray(dados.routes) ||
        !dados.routes.length
    ) {
        throw new Error('Nenhuma rota de carro foi encontrada.');
    }

    const rota = dados.routes[0];

    const resultado = {
        distanciaKm: Number((rota.distance / 1000).toFixed(2)),
        duracaoMin: Math.round(rota.duration / 60),
        linha: rota.geometry.coordinates.map(([lon, lat]) => [lat, lon])
    };

    rotaCache.set(chave, resultado);

    return resultado;
}

// =====================================
// SISTEMA DE PREÇO (gera distancia_km e valor)
// =====================================

async function calcularPrecoEntrega(retirada, destino) {
    const [coordRetirada, coordDestino] = await Promise.all([
        geocodificarEndereco(retirada),
        geocodificarEndereco(destino)
    ]);

    if (!coordRetirada || !coordDestino) {
        return {
            ok: false,
            coordRetirada,
            coordDestino,
            erro: 'Não foi possível localizar um dos endereços. Confira os endereços e tente novamente.'
        };
    }

    try {
        const rota = await consultarRotaOSRM(coordRetirada, coordDestino);

        const custoDistancia = rota.distanciaKm * PRECO_CONFIG.valorPorKm;
        const bruto = PRECO_CONFIG.taxaBase + custoDistancia;

        const valor = Number(Math.max(PRECO_CONFIG.valorMinimo, bruto).toFixed(2));

        return {
            ok: true,
            distanciaKm: rota.distanciaKm,
            duracaoMin: rota.duracaoMin,
            linhaRota: rota.linha,
            custoDistancia,
            minimoAplicado: bruto < PRECO_CONFIG.valorMinimo,
            valor,
            valorFormatado: formatarMoedaBR(valor),
            coordRetirada,
            coordDestino
        };

    } catch (error) {
        console.error('Erro ao calcular rota:', error);

        return {
            ok: false,
            coordRetirada,
            coordDestino,
            erro: 'Não foi possível calcular a rota de carro. Tente novamente.'
        };
    }
}

// =====================================
// PRÉVIA DA ROTA E DO PREÇO NO FORMULÁRIO
// =====================================

function garantirPainelPreco() {
    return elemento('delivery-price-preview');
}

function mensagemPadraoPreview() {
    return `
        <h3>Estimativa do valor da entrega</h3>
        <p>Informe o CEP e o número de retirada e de destino para calcular a distância e o preço.</p>
    `;
}

function removerMapaPreview() {
    if (previewMap) {
        try {
            previewMap.remove();
        } catch (error) {
            console.warn('Erro ao remover mapa da prévia:', error);
        }

        previewMap = null;
    }
}

function desenharMapaPreview(calculo) {
    removerMapaPreview();

    const container = elemento('preview-map');

    if (!container || typeof L === 'undefined') return;

    previewMap = L.map(container, { scrollWheelZoom: false });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors'
    }).addTo(previewMap);

    const linha = L.polyline(calculo.linhaRota, {
        color: '#16784B',
        weight: 5,
        opacity: 0.9
    }).addTo(previewMap);

    L.circleMarker(calculo.coordRetirada, {
        radius: 8,
        color: '#105c38',
        fillColor: '#16784B',
        fillOpacity: 1
    }).bindTooltip('Retirada').addTo(previewMap);

    L.circleMarker(calculo.coordDestino, {
        radius: 8,
        color: '#0f241a',
        fillColor: '#a83232',
        fillOpacity: 1
    }).bindTooltip('Destino').addTo(previewMap);

    previewMap.fitBounds(linha.getBounds(), { padding: [30, 30] });

    setTimeout(() => previewMap?.invalidateSize(), 150);
}

function atualizarPreviaPreco() {
    clearTimeout(timerPreviewPreco);

    const token = ++precoPreviewToken;

    timerPreviewPreco = setTimeout(async () => {
        const preview = garantirPainelPreco();
        if (!preview) return;

        const retirada = elemento('pickup-address')?.value.trim() || '';
        const destino = elemento('delivery-address')?.value.trim() || '';

        removerMapaPreview();

        if (!cepDados.pickup || !cepDados.delivery || retirada.length < 6 || destino.length < 6) {
            preview.innerHTML = mensagemPadraoPreview();
            return;
        }

        preview.innerHTML = `
            <h3>Estimativa do valor da entrega</h3>
            <p>Calculando rota e valor da entrega...</p>
        `;

        const calculo = await calcularPrecoEntrega(retirada, destino);

        if (token !== precoPreviewToken) return;

        if (!calculo.ok) {
            preview.innerHTML = `
                <h3>Estimativa do valor da entrega</h3>
                <p>${escaparHTML(calculo.erro)}</p>
            `;
            return;
        }

        preview.innerHTML = `
            <h3>Estimativa do valor da entrega</h3>
            <p><strong>Rota:</strong> CEP ${escaparHTML(elemento('pickup-cep')?.value || '')} → CEP ${escaparHTML(elemento('delivery-cep')?.value || '')}</p>
            <p><strong>Distância pela rota de carro:</strong> ${calculo.distanciaKm.toFixed(2)} km</p>
            <p><strong>Tempo estimado:</strong> ${calculo.duracaoMin} min</p>
            <p><strong>Taxa base:</strong> ${formatarMoedaBR(PRECO_CONFIG.taxaBase)}</p>
            <p><strong>Distância (${calculo.distanciaKm.toFixed(2)} km × ${formatarMoedaBR(PRECO_CONFIG.valorPorKm)}):</strong> ${formatarMoedaBR(calculo.custoDistancia)}</p>
            ${calculo.minimoAplicado ? `<p><em>Valor mínimo de ${formatarMoedaBR(PRECO_CONFIG.valorMinimo)} aplicado.</em></p>` : ''}
            <p class="delivery-price-total"><strong>Total estimado: ${calculo.valorFormatado}</strong></p>
            <div id="preview-map" class="route-preview-map"
                 role="img" aria-label="Mapa com a rota entre retirada e destino"></div>
        `;

        desenharMapaPreview(calculo);

        anunciarLeitorTela(
            `Distância ${calculo.distanciaKm.toFixed(2)} quilômetros. Valor estimado ${calculo.valorFormatado}.`
        );
    }, 800);
}

// =====================================
// HTML DO PREÇO (campos distancia_km e valor)
// =====================================

function renderizarPrecoEntregaHTML(entrega) {
    if (
        entrega.valor === undefined ||
        entrega.valor === null ||
        !Number.isFinite(Number(entrega.valor))
    ) {
        return '';
    }

    const distancia = Number(entrega.distancia_km || 0);

    return `
        <div class="delivery-price-info">
            <p>
                <strong>Distância:</strong>
                ${distancia.toFixed(2)} km
            </p>

            <p class="delivery-price-total">
                <strong>Valor da entrega:</strong>
                ${escaparHTML(formatarMoedaBR(entrega.valor))}
            </p>

            ${entrega.forma_pagamento ? `<p><strong>Pagamento:</strong> ${escaparHTML(entrega.forma_pagamento)}</p>` : ''}
        </div>
    `;
}

function renderizarPrecoDestaqueHTML(entrega) {
    const valido =
        entrega.valor !== undefined &&
        entrega.valor !== null &&
        Number.isFinite(Number(entrega.valor));

    if (!valido) {
        return `
            <p class="delivery-price-badge sem-preco">
                <span>Valor</span>
                <strong>Não informado</strong>
            </p>
        `;
    }

    const distancia = Number(entrega.distancia_km || 0);

    return `
        <p class="delivery-price-badge">
            <span>Valor da entrega</span>
            <strong>${escaparHTML(formatarMoedaBR(entrega.valor))}</strong>
            ${distancia ? `<small>${distancia.toFixed(2)} km • ${escaparHTML(entrega.tipo_veiculo || '')}</small>` : ''}
        </p>
    `;
}

// =====================================
// SELEÇÃO DE PERFIL
// =====================================

function selectRole(role) {
    if (!['vendor', 'driver'].includes(role)) return;

    currentRole = role;

    const vendor = elemento('btn-vendor');
    const driver = elemento('btn-driver');

    if (vendor) {
        vendor.classList.toggle('active-role', role === 'vendor');
        vendor.setAttribute('aria-pressed', String(role === 'vendor'));
    }

    if (driver) {
        driver.classList.toggle('active-role', role === 'driver');
        driver.setAttribute('aria-pressed', String(role === 'driver'));
    }

    anunciarLeitorTela(
        role === 'vendor'
            ? 'Perfil selecionado: Empresa.'
            : 'Perfil selecionado: Entregador.'
    );
}

function selectRegisterRole(role) {
    if (!['vendor', 'driver'].includes(role)) return;

    registerRole = role;

    const vendor = elemento('register-vendor');
    const driver = elemento('register-driver');

    if (!vendor || !driver) return;

    vendor.classList.toggle('active-role', role === 'vendor');
    driver.classList.toggle('active-role', role === 'driver');

    vendor.setAttribute('aria-pressed', String(role === 'vendor'));
    driver.setAttribute('aria-pressed', String(role === 'driver'));

    // Campos específicos de cada tabela
    const camposEmpresa = elemento('register-company-fields');
    const camposEntregador = elemento('register-driver-fields');
    const rotuloDocumento = elemento('register-document-label');

    if (camposEmpresa) camposEmpresa.hidden = role !== 'vendor';
    if (camposEntregador) camposEntregador.hidden = role !== 'driver';
    if (rotuloDocumento) {
        rotuloDocumento.textContent = role === 'vendor' ? 'CNPJ' : 'CPF';
    }

    anunciarLeitorTela(
        role === 'vendor'
            ? 'Perfil de cadastro selecionado: Empresa.'
            : 'Perfil de cadastro selecionado: Entregador.'
    );
}

// =====================================
// LOGIN
// =====================================

async function doLogin() {
    limparFeedback('auth-feedback');

    limparErrosCampos(['login-email', 'login-password']);

    const email = elemento('login-email')?.value.trim() || '';
    const password = elemento('login-password')?.value || '';

    if (!email) {
        marcarCampoInvalido('login-email', true);
        exibirFeedback('auth-feedback', 'Informe seu endereço de e-mail.');
        elemento('login-email')?.focus();
        return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        marcarCampoInvalido('login-email', true);
        exibirFeedback('auth-feedback', 'Informe um endereço de e-mail válido.');
        elemento('login-email')?.focus();
        return;
    }

    if (!password) {
        marcarCampoInvalido('login-password', true);
        exibirFeedback('auth-feedback', 'Informe sua senha.');
        elemento('login-password')?.focus();
        return;
    }

    authBloqueado = true;

    try {
        const result = await auth.signInWithEmailAndPassword(email, password);

        currentUser = result.user;

        const perfil = await carregarPerfil(currentUser.uid);

        if (!perfil) {
            throw new Error('Perfil do usuário não encontrado no banco de dados.');
        }

        if (perfil.role !== currentRole) {
            const nomePerfil = perfil.role === 'vendor' ? 'Empresa' : 'Entregador';

            throw new Error(
                `Esta conta pertence ao perfil ${nomePerfil}. Selecione o perfil correto.`
            );
        }

        currentUserData = perfil.data;

        abrirAplicacao();

    } catch (error) {
        console.error('Erro no login:', error);

        if (auth.currentUser) {
            await auth.signOut().catch(console.error);
        }

        currentUser = null;
        currentUserData = null;

        const mensagens = {
            'auth/invalid-credential': 'E-mail ou senha incorretos.',
            'auth/user-not-found': 'Nenhuma conta encontrada com este e-mail.',
            'auth/wrong-password': 'Senha incorreta.',
            'auth/too-many-requests': 'Muitas tentativas. Tente novamente mais tarde.',
            'auth/network-request-failed': 'Erro de conexão. Verifique sua internet.'
        };

        exibirFeedback(
            'auth-feedback',
            mensagens[error.code] || error.message || 'Não foi possível entrar.',
            'error'
        );

    } finally {
        authBloqueado = false;
    }
}

// =====================================
// ABRIR APLICAÇÃO
// =====================================

function abrirAplicacao() {
    if (!usuarioAutenticado() || !currentUserData) return;

    limparFeedback('auth-feedback');
    limparFeedback('app-feedback');

    const login = elemento('view-login');
    const app = elemento('view-app');
    const navList = elemento('nav-list');

    if (login) login.hidden = true;
    if (app) app.hidden = false;

    if (!navList) return;

    const title = elemento('header-title');
    const subtitle = elemento('header-subtitle');
    const userName = elemento('user-name');

    if (userName) {
        userName.hidden = false;
        userName.textContent = nomeUsuario();
    }

    if (currentRole === 'vendor') {
        if (title) title.textContent = 'Painel da Empresa';
        if (subtitle) subtitle.textContent = 'Gerencie e acompanhe seus pedidos.';

        navList.innerHTML = `
            <li><button type="button" class="nav-btn" data-target="sub-vendor-dash"
                onclick="navigateApp('sub-vendor-dash')">Dashboard</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-vendor-new"
                onclick="navigateApp('sub-vendor-new')">Nova Solicitação</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-vendor-track"
                onclick="navigateApp('sub-vendor-track')">Acompanhamento</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-chat"
                onclick="navigateApp('sub-chat')">Chat</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-history"
                onclick="navigateApp('sub-history')">Histórico</button></li>

            <li><button type="button" class="nav-btn" onclick="logout()">Sair</button></li>
        `;

        navigateApp('sub-vendor-dash');

    } else {
        if (title) title.textContent = 'Entregas Disponíveis';
        if (subtitle) subtitle.textContent = 'Acompanhe suas solicitações.';

        navList.innerHTML = `
            <li><button type="button" class="nav-btn" data-target="sub-driver-dash"
                onclick="navigateApp('sub-driver-dash')">Minhas Entregas</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-chat"
                onclick="navigateApp('sub-chat')">Chat</button></li>

            <li><button type="button" class="nav-btn" data-target="sub-history"
                onclick="navigateApp('sub-history')">Histórico</button></li>

            <li><button type="button" class="nav-btn" onclick="logout()">Sair</button></li>
        `;

        navigateApp('sub-driver-dash');
    }

    observarEntregas();

    elemento('main-content')?.focus();
}

// =====================================
// RESTAURAR SESSÃO FIREBASE
// =====================================

function iniciarAutenticacao() {
    if (authStateInitialized) return;
    authStateInitialized = true;

    auth.onAuthStateChanged(async user => {
        // Login e cadastro controlam o próprio fluxo
        if (authBloqueado) return;

        if (!user) {
            currentUser = null;
            currentUserData = null;

            const app = elemento('view-app');
            const login = elemento('view-login');

            if (app) app.hidden = true;
            if (login) login.hidden = false;

            pararObservacaoEntregas();
            pararChat();
            limparMiniMapas();
            removerMapaPreview();

            return;
        }

        currentUser = user;

        try {
            const perfil = await carregarPerfil(user.uid);

            if (!perfil) {
                throw new Error('Perfil do usuário não encontrado.');
            }

            currentUserData = perfil.data;
            currentRole = perfil.role;

            abrirAplicacao();

        } catch (error) {
            console.warn('Falha temporária ao restaurar sessão:', error);

            if (!auth.currentUser) {
                currentUser = null;
                currentUserData = null;
                exibirFeedback(
                    'auth-feedback',
                    'Não foi possível restaurar sua sessão. Faça login novamente.'
                );
            }
        }
    });
}

// =====================================
// CABEÇALHO
// =====================================

function atualizarCabecalho(viewId) {
    const title = elemento('header-title');
    const subtitle = elemento('header-subtitle');

    if (!title || !subtitle) return;

    const cabecalhos = {
        'sub-vendor-dash': ['Painel da Empresa', 'Gerencie e acompanhe seus pedidos.'],
        'sub-vendor-new': ['Nova Solicitação', 'Cadastre uma nova entrega.'],
        'sub-vendor-track': ['Acompanhamento', 'Acompanhe suas entregas.'],
        'sub-driver-dash': ['Entregas Disponíveis', 'Acompanhe suas solicitações.'],
        'sub-chat': ['Chat da Entrega', 'Converse em tempo real sobre suas entregas ativas.'],
        'sub-history': ['Histórico de Entregas', 'Consulte suas entregas concluídas.']
    };

    const dados = cabecalhos[viewId];

    if (dados) {
        title.textContent = dados[0];
        subtitle.textContent = dados[1];
    }
}

// =====================================
// NAVEGAÇÃO
// =====================================

function navigateApp(viewId) {
    limparFeedback('app-feedback');

    if (viewId === 'sub-chat') {
        garantirEstruturaChat();
    }

    const target = elemento(viewId);

    if (!target || !target.classList.contains('view')) {
        console.error(`Tela não encontrada: ${viewId}`);
        return;
    }

    if (viewId !== 'sub-vendor-track') {
        limparMiniMapas();
    }

    if (viewId !== 'sub-vendor-new') {
        removerMapaPreview();
    }

    document.querySelectorAll('.main-content .view').forEach(view => {
        view.classList.remove('active');
        view.hidden = true;
    });

    target.hidden = false;

    requestAnimationFrame(() => {
        target.classList.add('active');

        if (viewId === 'sub-vendor-track') {
            renderizarAcompanhamentoEmpresa(
                entregasEmpresaAtuais,
                entregaAcompanhamentoId
            );
        }

        if (viewId === 'sub-vendor-new') {
            atualizarPreviaPreco();
        }

        if (viewId === 'sub-chat') {
            renderizarListaChats();
        }
    });

    document.querySelectorAll('#nav-list button.nav-btn').forEach(btn => {
        const isCurrent = btn.dataset.target === viewId;

        btn.classList.toggle('active', isCurrent);

        if (isCurrent) {
            btn.setAttribute('aria-current', 'page');
        } else {
            btn.removeAttribute('aria-current');
        }
    });

    atualizarCabecalho(viewId);
    closeMobileMenu();
}

// =====================================
// MENU MOBILE
// =====================================

function toggleMobileMenu() {
    const sidebar = elemento('main-sidebar');
    const btn = elemento('menu-toggle-btn');
    const backdrop = elemento('sidebar-backdrop');

    if (!sidebar || !btn) return;

    const isOpen = sidebar.classList.toggle('mobile-active');

    btn.setAttribute('aria-expanded', String(isOpen));
    btn.setAttribute(
        'aria-label',
        isOpen ? 'Fechar menu de navegação' : 'Abrir menu de navegação'
    );

    if (backdrop) backdrop.hidden = !isOpen;

    if (isOpen) {
        sidebar.querySelector('button')?.focus();
    }
}

function closeMobileMenu() {
    const sidebar = elemento('main-sidebar');
    const btn = elemento('menu-toggle-btn');
    const backdrop = elemento('sidebar-backdrop');

    sidebar?.classList.remove('mobile-active');

    if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-label', 'Abrir menu de navegação');
    }

    if (backdrop) backdrop.hidden = true;
}

document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;

    const sidebar = elemento('main-sidebar');

    if (sidebar?.classList.contains('mobile-active')) {
        closeMobileMenu();
        elemento('menu-toggle-btn')?.focus();
    }
});

// =====================================
// LOGIN / CADASTRO (ABAS)
// =====================================

function showAuthForm(form) {
    limparFeedback('auth-feedback');

    const login = elemento('login-form');
    const register = elemento('register-form');

    const loginTab = elemento('tab-login');
    const registerTab = elemento('tab-register');

    if (!login || !register) return;

    const isRegister = form === 'register';

    login.hidden = isRegister;
    register.hidden = !isRegister;

    if (loginTab) {
        loginTab.classList.toggle('active-role', !isRegister);
        loginTab.setAttribute('aria-selected', String(!isRegister));
        loginTab.setAttribute('tabindex', isRegister ? '-1' : '0');
    }

    if (registerTab) {
        registerTab.classList.toggle('active-role', isRegister);
        registerTab.setAttribute('aria-selected', String(isRegister));
        registerTab.setAttribute('tabindex', isRegister ? '0' : '-1');
    }

    if (isRegister) selectRegisterRole(registerRole);
}

// =====================================
// CADASTRO
// empresa:    id_empresa, cnpj, nome, email, telefone, endereco
// entregador: id_entregador, cpf, nome, email, telefone,
//             tipo_veiculo, placa_veiculo
// =====================================

async function doRegister() {
    limparFeedback('auth-feedback');

    const ids = [
        'register-name',
        'register-document',
        'register-email',
        'register-password',
        'register-confirm-password',
        'register-address',
        'register-vehicle-type',
        'register-vehicle-plate',
        'register-phone'
    ];

    limparErrosCampos(ids);

    const ehEmpresa = registerRole === 'vendor';

    const nome = elemento('register-name')?.value.trim() || '';
    const documento = somenteDigitos(elemento('register-document')?.value);
    const email = elemento('register-email')?.value.trim() || '';
    const password = elemento('register-password')?.value || '';
    const confirmPassword = elemento('register-confirm-password')?.value || '';
    const telefone = elemento('register-phone')?.value.trim() || '';

    const campos = [
        ['register-name', nome, ehEmpresa ? 'Informe o nome da empresa.' : 'Informe seu nome completo.'],
        ['register-document', documento, ehEmpresa ? 'Informe o CNPJ.' : 'Informe o CPF.'],
        ['register-email', email, 'Informe seu e-mail.'],
        ['register-password', password, 'Informe uma senha.'],
        ['register-confirm-password', confirmPassword, 'Confirme sua senha.']
    ];

    for (const [id, value, mensagem] of campos) {
        if (!value) {
            marcarCampoInvalido(id, true);
            exibirFeedback('auth-feedback', mensagem);
            elemento(id)?.focus();
            return;
        }
    }

    const tamanhoDocumento = ehEmpresa ? 14 : 11;

    if (documento.length !== tamanhoDocumento) {
        marcarCampoInvalido('register-document', true);
        exibirFeedback(
            'auth-feedback',
            ehEmpresa ? 'O CNPJ deve ter 14 dígitos.' : 'O CPF deve ter 11 dígitos.'
        );
        elemento('register-document')?.focus();
        return;
    }

    // Limites das colunas: nome e email VARCHAR(100), telefone VARCHAR(20)
    if (nome.length > 100 || email.length > 100) {
        marcarCampoInvalido(nome.length > 100 ? 'register-name' : 'register-email', true);
        exibirFeedback('auth-feedback', 'Nome e e-mail aceitam no máximo 100 caracteres.');
        return;
    }

    if (telefone.length > 20) {
        marcarCampoInvalido('register-phone', true);
        exibirFeedback('auth-feedback', 'O telefone aceita no máximo 20 caracteres.');
        return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        marcarCampoInvalido('register-email', true);
        exibirFeedback('auth-feedback', 'Informe um e-mail válido.');
        elemento('register-email')?.focus();
        return;
    }

    if (password.length < 6) {
        marcarCampoInvalido('register-password', true);
        exibirFeedback('auth-feedback', 'A senha precisa ter pelo menos 6 caracteres.');
        elemento('register-password')?.focus();
        return;
    }

    if (password !== confirmPassword) {
        marcarCampoInvalido('register-confirm-password', true);
        exibirFeedback('auth-feedback', 'As senhas não coincidem.');
        elemento('register-confirm-password')?.focus();
        return;
    }

    // Campos específicos de cada tabela
    const extras = {};

    if (ehEmpresa) {
        const endereco = elemento('register-address')?.value.trim() || '';

        if (endereco.length > 200) {
            marcarCampoInvalido('register-address', true);
            exibirFeedback('auth-feedback', 'O endereço aceita no máximo 200 caracteres.');
            elemento('register-address')?.focus();
            return;
        }

        extras.endereco = endereco || null;

    } else {
        const tipoVeiculo = elemento('register-vehicle-type')?.value.trim() || '';
        const placa = elemento('register-vehicle-plate')?.value.trim().toUpperCase() || '';

        if (!tipoVeiculo) {
            marcarCampoInvalido('register-vehicle-type', true);
            exibirFeedback('auth-feedback', 'Informe o tipo de veículo.');
            elemento('register-vehicle-type')?.focus();
            return;
        }

        if (tipoVeiculo.length > 20 || placa.length > 10) {
            marcarCampoInvalido(
                tipoVeiculo.length > 20 ? 'register-vehicle-type' : 'register-vehicle-plate',
                true
            );
            exibirFeedback('auth-feedback', 'Tipo de veículo (máx. 20) ou placa (máx. 10) inválidos.');
            return;
        }

        extras.tipo_veiculo = tipoVeiculo;
        extras.placa_veiculo = placa || null; // placa pode ser NULL
    }

    let createdUser = null;

    authBloqueado = true;

    try {
        const result = await auth.createUserWithEmailAndPassword(email, password);

        createdUser = result.user;

        await createdUser.updateProfile({ displayName: nome });

        const colecao = ehEmpresa ? COL.empresa : COL.entregador;
        const campoDocumento = ehEmpresa ? 'cnpj' : 'cpf';

        const perfilRef = db.collection(colecao).doc(createdUser.uid);

        // UNIQUE de cnpj/cpf: documento "trava" gravado na mesma transação
        const travaRef = db.collection(COL.unicos).doc(`${campoDocumento}_${documento}`);

        const dadosPerfil = ehEmpresa
            ? {
                id_empresa: createdUser.uid,
                cnpj: documento,
                nome,
                email,
                telefone: telefone || null,
                ...extras
            }
            : {
                id_entregador: createdUser.uid,
                cpf: documento,
                nome,
                email,
                telefone: telefone || null,
                ...extras
            };

        await db.runTransaction(async transaction => {
            const trava = await transaction.get(travaRef);

            if (trava.exists) {
                const erro = new Error(
                    ehEmpresa
                        ? 'Este CNPJ já está cadastrado.'
                        : 'Este CPF já está cadastrado.'
                );
                erro.code = 'app/documento-duplicado';
                throw erro;
            }

            transaction.set(travaRef, { uid: createdUser.uid });
            transaction.set(perfilRef, dadosPerfil);
        });

        await auth.signOut();

        currentUser = null;
        currentUserData = null;

        const mensagem = ehEmpresa
            ? 'Conta de empresa criada com sucesso! Faça login.'
            : 'Conta de entregador criada com sucesso! Faça login.';

        showAuthForm('login');

        selectRole(registerRole);

        if (elemento('login-email')) {
            elemento('login-email').value = email;
        }

        if (elemento('login-password')) {
            elemento('login-password').value = '';
        }

        registerRole = 'vendor';
        selectRegisterRole('vendor');

        exibirFeedback('auth-feedback', mensagem, 'success');
        elemento('login-password')?.focus();

    } catch (error) {
        console.error('Erro no cadastro:', error);

        // Desfaz a conta criada no Authentication se o perfil não foi salvo
        if (createdUser) {
            await createdUser.delete().catch(async () => {
                await auth.signOut().catch(console.error);
            });
        }

        const mensagens = {
            'auth/email-already-in-use': 'Este e-mail já está cadastrado.',
            'auth/invalid-email': 'O e-mail informado é inválido.',
            'auth/weak-password': 'A senha é muito fraca.',
            'auth/network-request-failed': 'Erro de conexão. Verifique sua internet.',
            'app/documento-duplicado': error.message
        };

        exibirFeedback(
            'auth-feedback',
            mensagens[error.code] ||
                (createdUser
                    ? 'Não foi possível salvar o perfil no banco de dados. Tente novamente.'
                    : error.message || 'Não foi possível criar a conta.'),
            'error'
        );

    } finally {
        authBloqueado = false;
    }
}

// =====================================
// PUBLICAR ENTREGA (grava em entrega e historico_status)
// =====================================

async function publishDelivery() {
    limparFeedback('app-feedback');

    if (!usuarioAutenticado() || currentRole !== 'vendor') {
        exibirFeedback(
            'app-feedback',
            'Somente empresas autenticadas podem publicar entregas.'
        );
        return;
    }

    if (deliveryActionPending) return;

    const campos = [
        { id: 'pickup-cep', label: 'CEP de retirada' },
        { id: 'pickup-number', label: 'Número de retirada' },
        { id: 'delivery-cep', label: 'CEP de destino' },
        { id: 'delivery-number', label: 'Número de destino' }
    ];

    limparErrosCampos([
        ...campos.map(campo => campo.id),
        'delivery-vehicle',
        'delivery-instructions'
    ]);

    for (const campo of campos) {
        const input = elemento(campo.id);

        if (!input || !input.value.trim()) {
            marcarCampoInvalido(campo.id, true);
            exibirFeedback('app-feedback', `O campo "${campo.label}" é obrigatório.`);
            input?.focus();
            return;
        }
    }

    if (!cepDados.pickup || !cepDados.delivery) {
        const faltando = !cepDados.pickup ? 'pickup' : 'delivery';
        marcarCampoInvalido(`${faltando}-cep`, true);
        exibirFeedback('app-feedback', 'Informe um CEP válido de retirada e de destino.');
        elemento(`${faltando}-cep`)?.focus();
        return;
    }

    const retirada = elemento('pickup-address').value.trim();
    const destino = elemento('delivery-address').value.trim();

    // endereco_coleta / endereco_destino: VARCHAR(200)
    if (retirada.length > 200 || destino.length > 200) {
        exibirFeedback('app-feedback', 'Os endereços aceitam no máximo 200 caracteres.');
        return;
    }

    const tipoVeiculo = elemento('delivery-vehicle')?.value || '';

    if (!TIPOS_VEICULO.includes(tipoVeiculo)) {
        marcarCampoInvalido('delivery-vehicle', true);
        exibirFeedback('app-feedback', 'Selecione o tipo de veículo da entrega.');
        elemento('delivery-vehicle')?.focus();
        return;
    }

    // descricao: VARCHAR(255)
    const descricao = elemento('delivery-instructions')?.value.trim() || '';

    if (descricao.length > 255) {
        marcarCampoInvalido('delivery-instructions', true);
        exibirFeedback('app-feedback', 'A descrição aceita no máximo 255 caracteres.');
        elemento('delivery-instructions')?.focus();
        return;
    }

    // forma_pagamento: VARCHAR(30)
    const formaPagamento = elemento('delivery-payment')?.value.trim() || '';

    if (formaPagamento.length > 30) {
        exibirFeedback('app-feedback', 'A forma de pagamento aceita no máximo 30 caracteres.');
        return;
    }

    deliveryActionPending = true;

    const botaoSubmit = elemento('new-delivery-form')?.querySelector(
        'button[type="submit"], input[type="submit"]'
    );

    if (botaoSubmit) {
        botaoSubmit.disabled = true;
        botaoSubmit.dataset.originalText =
            botaoSubmit.textContent || botaoSubmit.value || '';

        if (botaoSubmit.tagName === 'BUTTON') {
            botaoSubmit.textContent = 'Calculando e publicando...';
        }
    }

    try {
        exibirFeedback(
            'app-feedback',
            'Calculando a rota e o preço da entrega...',
            'success'
        );

        const calculo = await calcularPrecoEntrega(retirada, destino);

        if (!calculo.ok) {
            marcarCampoInvalido('pickup-address', !calculo.coordRetirada);
            marcarCampoInvalido('delivery-address', !calculo.coordDestino);

            exibirFeedback('app-feedback', calculo.erro);
            return;
        }

        const entregaRef = db.collection(COL.entrega).doc();
        const historicoRef = db.collection(COL.historico).doc();

        const lote = db.batch();

        lote.set(entregaRef, {
            id_entrega: entregaRef.id,
            id_empresa: currentUser.uid,
            id_entregador: null,
            endereco_coleta: retirada,
            endereco_destino: destino,
            descricao: descricao || null,
            distancia_km: calculo.distanciaKm,
            tipo_veiculo: tipoVeiculo,
            valor: calculo.valor,
            forma_pagamento: formaPagamento || null,
            status: 'pendente',
            data_solicitacao: timestampServidor(),
            data_aceite: null,
            data_conclusao: null
        });

        lote.set(historicoRef, {
            id_historico: historicoRef.id,
            id_entrega: entregaRef.id,
            status_anterior: null,
            status_novo: 'pendente',
            data_evento: timestampServidor()
        });

        await lote.commit();

        elemento('new-delivery-form')?.reset();
        cepDados.pickup = null;
        cepDados.delivery = null;
        statusCEP('pickup', '');
        statusCEP('delivery', '');

        precoPreviewToken++;
        clearTimeout(timerPreviewPreco);
        removerMapaPreview();

        const preview = elemento('delivery-price-preview');
        if (preview) preview.innerHTML = mensagemPadraoPreview();

        navigateApp('sub-vendor-dash');

        exibirFeedback(
            'app-feedback',
            `Entrega publicada! Distância: ${calculo.distanciaKm.toFixed(2)} km | Valor: ${calculo.valorFormatado}`,
            'success'
        );

    } catch (error) {
        console.error('Erro ao publicar entrega:', error);

        exibirFeedback(
            'app-feedback',
            'Não foi possível publicar a entrega: ' + error.message
        );

    } finally {
        deliveryActionPending = false;

        if (botaoSubmit) {
            botaoSubmit.disabled = false;

            if (botaoSubmit.tagName === 'BUTTON') {
                botaoSubmit.textContent =
                    botaoSubmit.dataset.originalText || 'Publicar Chamado';
            } else {
                botaoSubmit.value =
                    botaoSubmit.dataset.originalText || 'Publicar Chamado';
            }
        }
    }
}

// =====================================
// LISTENERS DE ENTREGAS (tempo real)
// =====================================

function pararObservacaoEntregas() {
    unsubscribeDeliveries.forEach(pararListener);
    unsubscribeDeliveries = [];
    enriquecimentoToken++;
}

function observarEntregas() {
    pararObservacaoEntregas();

    if (!usuarioAutenticado()) return;

    if (currentRole === 'vendor') {
        observarEntregasEmpresa();
    } else {
        observarEntregasEntregador();
    }
}

function documentoParaEntrega(doc) {
    return { ...doc.data(), id_entrega: doc.id };
}

function ordenarEntregas(lista) {
    return lista.sort((a, b) =>
        obterMilissegundos(b.data_solicitacao) - obterMilissegundos(a.data_solicitacao)
    );
}

// Completa nomes/telefones e atualiza todas as telas
async function processarEntregas(lista) {
    const token = ++enriquecimentoToken;

    const completas = await enriquecerEntregas(lista);

    // Descarta resultado antigo se chegou um mais novo (ou saiu da conta)
    if (token !== enriquecimentoToken || !usuarioAutenticado()) return;

    if (currentRole === 'vendor') {
        renderizarEntregasEmpresa(completas);
    } else {
        entregadoresAtualizarLista(completas);
        renderizarEntregasMotorista(completas);
    }

    if (elemento('sub-chat') && !elemento('sub-chat').hidden) {
        renderizarListaChats();
    }

    renderizarHistorico(completas);
}

function observarEntregasEmpresa() {
    const consulta = db.collection(COL.entrega)
        .where('id_empresa', '==', currentUser.uid);

    const unsubscribe = consulta.onSnapshot(snapshot => {
        const entregas = [];

        snapshot.forEach(doc => entregas.push(documentoParaEntrega(doc)));

        processarEntregas(ordenarEntregas(entregas));

    }, error => {
        console.error('Erro ao consultar entregas da empresa:', error);

        exibirFeedback('app-feedback', 'Não foi possível atualizar as entregas.');
    });

    unsubscribeDeliveries.push(unsubscribe);
}

function observarEntregasEntregador() {
    const pendentesMap = new Map();
    const atribuidasMap = new Map();

    function atualizarPainel() {
        const unificadas = new Map([...pendentesMap, ...atribuidasMap]);

        processarEntregas(ordenarEntregas(Array.from(unificadas.values())));
    }

    const unsubscribePending = db.collection(COL.entrega)
        .where('status', '==', 'pendente')
        .onSnapshot(snapshot => {
            snapshot.docChanges().forEach(change => {
                if (change.type === 'removed') {
                    pendentesMap.delete(change.doc.id);
                } else {
                    pendentesMap.set(change.doc.id, documentoParaEntrega(change.doc));
                }
            });

            atualizarPainel();

        }, error => {
            console.error('Erro nas entregas pendentes:', error);

            exibirFeedback(
                'app-feedback',
                'Não foi possível carregar as entregas disponíveis.'
            );
        });

    const unsubscribeAssigned = db.collection(COL.entrega)
        .where('id_entregador', '==', currentUser.uid)
        .onSnapshot(snapshot => {
            snapshot.docChanges().forEach(change => {
                if (change.type === 'removed') {
                    atribuidasMap.delete(change.doc.id);
                } else {
                    atribuidasMap.set(change.doc.id, documentoParaEntrega(change.doc));
                }
            });

            atualizarPainel();

        }, error => {
            console.error('Erro nas entregas atribuídas:', error);

            exibirFeedback('app-feedback', 'Não foi possível carregar suas entregas.');
        });

    unsubscribeDeliveries.push(unsubscribePending, unsubscribeAssigned);
}

// =====================================
// GEOCODIFICAÇÃO
// =====================================

function normalizarEndereco(texto) {
    return String(texto || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokensEndereco(texto) {
    const ignorar = new Set([
        'brasil', 'br', 'rua', 'avenida', 'av',
        'bairro', 'numero', 'n', 'de', 'da',
        'do', 'das', 'dos', 'e'
    ]);

    return normalizarEndereco(texto)
        .split(' ')
        .filter(token => token.length > 1 && !ignorar.has(token));
}

function calcularPontuacaoEndereco(endereco, resultado) {
    const entrada = tokensEndereco(endereco);
    const encontrado = tokensEndereco(resultado.display_name || '');

    if (!entrada.length || !encontrado.length) return 0;

    let correspondencias = 0;

    entrada.forEach(token => {
        if (encontrado.some(item =>
            item === token ||
            item.startsWith(token) ||
            token.startsWith(item)
        )) {
            correspondencias++;
        }
    });

    return correspondencias / entrada.length;
}

function gerarConsultasEndereco(endereco) {
    const original = String(endereco || '').trim();

    const consultas = [
        original,
        original.replace(/\b(nº|n°|numero|número)\b/gi, ' '),
        original.replace(/[,\-]/g, ' '),
        original.replace(/\b\d+\b/g, ' ')
    ];

    return [...new Set(
        consultas
            .map(item => item.replace(/\s+/g, ' ').trim())
            .filter(Boolean)
    )];
}

async function consultarNominatim(endereco) {
    const url = new URL('https://nominatim.openstreetmap.org/search');

    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('countrycodes', 'br');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('limit', '5');
    url.searchParams.set('q', endereco);

    const response = await fetch(url.toString(), {
        headers: { Accept: 'application/json' }
    });

    if (!response.ok) {
        throw new Error(`Erro na consulta de endereço: HTTP ${response.status}`);
    }

    return response.json();
}

function executarConsultaGeocode(endereco) {
    const tarefa = geocodeQueue.then(async () => {
        const agora = Date.now();

        const espera = Math.max(
            0,
            INTERVALO_GEOCODE - (agora - ultimaConsultaGeocode)
        );

        if (espera > 0) {
            await new Promise(resolve => setTimeout(resolve, espera));
        }

        ultimaConsultaGeocode = Date.now();

        return consultarNominatim(endereco);
    });

    geocodeQueue = tarefa.catch(() => null);

    return tarefa;
}

async function geocodificarEndereco(endereco) {
    const original = String(endereco || '').trim();

    if (!original) return null;

    const chaveCache = normalizarEndereco(original);

    if (geocodeCache.has(chaveCache)) {
        return geocodeCache.get(chaveCache);
    }

    const consultas = gerarConsultasEndereco(original);

    let melhorResultado = null;
    let melhorPontuacao = 0;

    try {
        for (const consulta of consultas) {
            const consultaCompleta = /brasil/i.test(consulta)
                ? consulta
                : `${consulta}, Brasil`;

            const resultados = await executarConsultaGeocode(consultaCompleta);

            if (!Array.isArray(resultados) || !resultados.length) {
                continue;
            }

            for (const resultado of resultados) {
                const latitude = Number(resultado.lat);
                const longitude = Number(resultado.lon);

                if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
                    continue;
                }

                const pontuacao = calcularPontuacaoEndereco(original, resultado);

                if (pontuacao > melhorPontuacao) {
                    melhorPontuacao = pontuacao;
                    melhorResultado = resultado;
                }
            }

            if (melhorPontuacao >= 0.85) {
                break;
            }
        }

        if (!melhorResultado || melhorPontuacao < 0.45) {
            console.warn(
                'Endereço não localizado com confiança suficiente:',
                original,
                'Pontuação:',
                melhorPontuacao
            );

            return null;
        }

        const coordenadas = [
            Number(melhorResultado.lat),
            Number(melhorResultado.lon)
        ];

        geocodeCache.set(chaveCache, coordenadas);

        return coordenadas;

    } catch (error) {
        console.error('Erro ao geocodificar endereço:', original, error);

        return null;
    }
}

// =====================================
// MINI MAPAS — LEAFLET
// =====================================

function limparMiniMapas() {
    trackingRenderToken++;

    miniMapsInstances.forEach(map => {
        try {
            map.remove();
        } catch (error) {
            console.warn('Erro ao destruir mini mapa:', error);
        }
    });

    miniMapsInstances.clear();
}

async function montarMiniMapasRota(entregas) {
    if (typeof L === 'undefined') {
        console.warn('Leaflet não foi carregado.');
        return;
    }

    limparMiniMapas();

    const token = trackingRenderToken;

    for (const entrega of entregas) {
        if (token !== trackingRenderToken) return;

        const container = elemento(`mini-map-${entrega.id_entrega}`);

        if (!container || !container.isConnected) continue;

        const mapa = L.map(container, {
            zoomControl: false,
            attributionControl: true,
            scrollWheelZoom: false
        }).setView([-15.7801, -47.9292], 4);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '&copy; OpenStreetMap contributors'
        }).addTo(mapa);

        miniMapsInstances.set(entrega.id_entrega, mapa);

        // A tabela não guarda coordenadas: geocodifica os endereços
        const origem = await geocodificarEndereco(entrega.endereco_coleta);

        if (token !== trackingRenderToken) return;

        const destino = await geocodificarEndereco(entrega.endereco_destino);

        if (token !== trackingRenderToken) return;
        if (!container.isConnected) continue;

        const pontos = [];

        if (origem) {
            pontos.push(origem);

            L.circleMarker(origem, {
                radius: 7,
                color: '#105c38',
                fillColor: '#16784B',
                fillOpacity: 1,
                weight: 2
            })
                .bindTooltip(`Retirada: ${escaparHTML(entrega.endereco_coleta || '-')}`, {
                    permanent: true,
                    direction: 'top',
                    offset: [0, -8],
                    opacity: 0.95
                })
                .addTo(mapa);
        }

        if (destino) {
            pontos.push(destino);

            L.circleMarker(destino, {
                radius: 7,
                color: '#0f241a',
                fillColor: '#a83232',
                fillOpacity: 1,
                weight: 2
            })
                .bindTooltip(`Destino: ${escaparHTML(entrega.endereco_destino || '-')}`, {
                    permanent: true,
                    direction: 'top',
                    offset: [0, -8],
                    opacity: 0.95
                })
                .addTo(mapa);
        }

        if (origem && destino) {
            let linha = [origem, destino];
            let tracejada = '6, 6';

            try {
                const rota = await consultarRotaOSRM(origem, destino);

                if (token !== trackingRenderToken) return;

                linha = rota.linha;
                tracejada = null;

            } catch (e) {
                console.warn('Usando linha reta no mapa:', e);
            }

            if (!container.isConnected) continue;

            const rotaLayer = L.polyline(linha, {
                color: '#16784B',
                weight: 4,
                opacity: 0.85,
                dashArray: tracejada
            }).addTo(mapa);

            mapa.fitBounds(rotaLayer.getBounds(), { padding: [35, 35] });

        } else if (pontos.length === 1) {
            mapa.setView(pontos[0], 14);

            exibirAvisoMapa(container, 'Um dos endereços não foi localizado');

        } else {
            exibirAvisoMapa(container, 'Endereços não localizados');
        }

        setTimeout(() => {
            if (
                miniMapsInstances.get(entrega.id_entrega) === mapa &&
                container.isConnected
            ) {
                mapa.invalidateSize();
            }
        }, 150);
    }
}

function exibirAvisoMapa(container, mensagem) {
    const wrapper = container.closest('.mini-map-wrapper');
    if (!wrapper) return;

    let aviso = wrapper.querySelector('.mini-map-notice');

    if (!aviso) {
        aviso = document.createElement('p');
        aviso.className = 'mini-map-notice';
        aviso.setAttribute('role', 'status');
        wrapper.appendChild(aviso);
    }

    aviso.textContent = mensagem;
}

// =====================================
// ESTRUTURA DO ACOMPANHAMENTO
// =====================================

function garantirEstruturaAcompanhamento() {
    const tela = elemento('sub-vendor-track');

    if (!tela) {
        console.error('Tela de acompanhamento não encontrada.');
        return null;
    }

    let lista = elemento('track-delivery-list');

    if (!lista) {
        lista = document.createElement('div');
        lista.id = 'track-delivery-list';
        lista.className = 'track-delivery-list';

        const painel = tela.querySelector('.glass-panel');

        if (painel) {
            painel.appendChild(lista);
        } else {
            tela.appendChild(lista);
        }
    }

    let titulo = elemento('track-selected-title');

    if (!titulo) {
        titulo = document.createElement('h2');
        titulo.id = 'track-selected-title';
        titulo.textContent = 'Etapas da entrega';

        lista.insertAdjacentElement('afterend', titulo);
    }

    let etapas = elemento('track-stepper');

    if (!etapas) {
        etapas = document.createElement('div');
        etapas.id = 'track-stepper';
        etapas.className = 'track-stepper';

        titulo.insertAdjacentElement('afterend', etapas);
    }

    return { lista, titulo, etapas };
}

// =====================================
// ACOMPANHAMENTO DA EMPRESA
// =====================================

function acompanharEntrega(idEntrega) {
    if (!idEntrega) return;

    entregaAcompanhamentoId = idEntrega;

    navigateApp('sub-vendor-track');

    requestAnimationFrame(() => {
        renderizarAcompanhamentoEmpresa(entregasEmpresaAtuais, idEntrega);
    });
}

function selecionarEntregaAcompanhamento(idEntrega) {
    if (!idEntrega) return;

    const entrega = entregasEmpresaAtuais.find(item => item.id_entrega === idEntrega);

    if (!entrega) return;

    entregaAcompanhamentoId = idEntrega;

    renderizarAcompanhamentoEmpresa(entregasEmpresaAtuais, idEntrega);
}

// =====================================
// CARD DO MINI MAPA
// =====================================

function renderizarMiniMapaHTML(entrega) {
    const id = escaparHTML(entrega.id_entrega);
    const rotulo = escaparHTML(rotuloEntrega(entrega));
    const status = escaparHTML(formatarStatus(entrega.status));
    const retirada = escaparHTML(entrega.endereco_coleta || 'Não informado');
    const destino = escaparHTML(entrega.endereco_destino || 'Não informado');
    const entregador = escaparHTML(entrega.entregador_nome || 'Aguardando entregador');
    const telefone = escaparHTML(entrega.entregador_telefone || '');

    return `
        <div class="mini-map-wrapper">

            <div class="mini-map-info">

                <div class="mini-map-info-header">
                    <strong>Entrega ${rotulo}</strong>
                    <span class="mini-map-status">${status}</span>
                </div>

                <div class="mini-map-address">
                    <span class="mini-map-point pickup"></span>
                    <div>
                        <small>Local de retirada</small>
                        <p>${retirada}</p>
                    </div>
                </div>

                <div class="mini-map-address">
                    <span class="mini-map-point destination"></span>
                    <div>
                        <small>Destino</small>
                        <p>${destino}</p>
                    </div>
                </div>

                <div class="mini-map-driver">
                    <strong>Entregador:</strong>
                    <span>${entregador}</span>
                    ${telefone ? `<span class="mini-map-driver-phone">${telefone}</span>` : ''}
                </div>

            </div>

            <div id="mini-map-${id}" class="mini-map" role="region"
                aria-label="Mapa da entrega ${rotulo}"></div>

        </div>
    `;
}

// =====================================
// ETAPAS DO ACOMPANHAMENTO
// =====================================

function renderizarEtapasAcompanhamento(entrega) {
    const estrutura = garantirEstruturaAcompanhamento();

    if (!estrutura) return;

    const { titulo, etapas } = estrutura;

    if (!entrega) {
        historicoRenderToken++;
        titulo.textContent = 'Etapas da entrega';

        etapas.innerHTML = `
            <p class="empty-track-msg">Nenhuma entrega em andamento selecionada.</p>
        `;

        return;
    }

    const status = normalizarStatus(entrega.status);

    const passo1 = true;
    const passo2 = Boolean(entrega.id_entregador) || ['aceita', 'em_andamento', 'concluida'].includes(status);
    const passo3 = ['em_andamento', 'concluida'].includes(status);
    const passo4 = status === 'concluida';

    titulo.textContent = `Etapas da entrega — ${rotuloEntrega(entrega)}`;

    etapas.innerHTML = `
        <ol class="track-steps-list">

            <li class="${passo1 ? 'done' : ''}">
                <strong>1. Solicitação publicada</strong>
                <span>Retirada: ${escaparHTML(entrega.endereco_coleta || '-')}</span>
            </li>

            <li class="${passo2 ? 'done' : ''}">
                <strong>2. Entregador atribuído</strong>
                <span>${escaparHTML(entrega.entregador_nome || 'Aguardando aceite de entregador')}</span>
            </li>

            <li class="${passo3 ? 'done' : ''}">
                <strong>3. Entrega em trânsito</strong>
                <span>Destino: ${escaparHTML(entrega.endereco_destino || '-')}</span>
            </li>

            <li class="${passo4 ? 'done' : ''}">
                <strong>4. Entrega concluída</strong>
                <span>Status: ${escaparHTML(formatarStatus(entrega.status))}</span>
            </li>

        </ol>

        <div id="track-status-history" class="track-status-history"></div>
    `;

    carregarHistoricoStatus(entrega.id_entrega);
}

// Lê a coleção historico_status da entrega selecionada
async function carregarHistoricoStatus(idEntrega) {
    const token = ++historicoRenderToken;

    try {
        const snapshot = await db.collection(COL.historico)
            .where('id_entrega', '==', idEntrega)
            .get();

        if (token !== historicoRenderToken) return;

        const container = elemento('track-status-history');
        if (!container) return;

        const registros = snapshot.docs
            .map(doc => ({ id_historico: doc.id, ...doc.data() }))
            .sort((a, b) =>
                obterMilissegundos(a.data_evento) - obterMilissegundos(b.data_evento)
            );

        if (!registros.length) {
            container.innerHTML = '';
            return;
        }

        container.innerHTML = `
            <h3>Histórico de status</h3>
            <ul>
                ${registros.map(item => `
                    <li>
                        ${escaparHTML(obterData(item.data_evento))} —
                        ${item.status_anterior ? `${escaparHTML(formatarStatus(item.status_anterior))} → ` : ''}
                        <strong>${escaparHTML(formatarStatus(item.status_novo))}</strong>
                    </li>
                `).join('')}
            </ul>
        `;

    } catch (error) {
        console.warn('Erro ao carregar histórico de status:', error);
    }
}

// =====================================
// RENDERIZAR ACOMPANHAMENTO
// =====================================

function renderizarAcompanhamentoEmpresa(entregas, selecionadaId = null) {
    const estrutura = garantirEstruturaAcompanhamento();

    if (!estrutura) return;

    const listaEl = estrutura.lista;

    const emAndamento = (entregas || []).filter(
        item => isEntregaEmAndamento(item.status)
    );

    if (!emAndamento.length) {
        limparMiniMapas();

        listaEl.innerHTML = `
            <article class="glass-panel delivery-item track-card-grid">
                <div class="del-info">
                    <h3>Nenhuma entrega em andamento</h3>
                    <p>Todas as entregas ativas da empresa aparecerão aqui.</p>
                </div>
            </article>
        `;

        renderizarEtapasAcompanhamento(null);

        return;
    }

    const ativaId =
        emAndamento.some(item => item.id_entrega === selecionadaId)
            ? selecionadaId
            : (
                emAndamento.some(item => item.id_entrega === entregaAcompanhamentoId)
                    ? entregaAcompanhamentoId
                    : emAndamento[0].id_entrega
            );

    entregaAcompanhamentoId = ativaId;

    listaEl.innerHTML = emAndamento.map(entrega => {
        const selecionada = entrega.id_entrega === ativaId;
        const id = escaparHTML(entrega.id_entrega);

        const entregador = entrega.entregador_nome
            ? `${escaparHTML(entrega.entregador_nome)}${
                entrega.entregador_telefone
                    ? ` — ${escaparHTML(entrega.entregador_telefone)}`
                    : ''
            }`
            : 'Aguardando entregador';

        return `
            <article class="glass-panel delivery-item track-card-grid ${selecionada ? 'selected-track' : ''}"
                data-delivery-id="${id}">

                <div class="del-info">

                    <h3>Entrega ${escaparHTML(rotuloEntrega(entrega))}</h3>

                    <p><strong>Status:</strong> ${escaparHTML(formatarStatus(entrega.status))}</p>

                    <p><strong>Retirada:</strong> ${escaparHTML(entrega.endereco_coleta || '-')}</p>

                    <p><strong>Destino:</strong> ${escaparHTML(entrega.endereco_destino || '-')}</p>

                    ${entrega.descricao ? `<p><strong>Descrição:</strong> ${escaparHTML(entrega.descricao)}</p>` : ''}

                    ${renderizarPrecoEntregaHTML(entrega)}

                    <p><strong>Entregador:</strong> ${entregador}</p>

                    <div class="del-actions"
                        style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;">

                        <button type="button" class="btn-primary"
                            onclick="selecionarEntregaAcompanhamento('${id}')">
                            Selecionar entrega
                        </button>

                    </div>
                </div>

                ${renderizarMiniMapaHTML(entrega)}

            </article>
        `;
    }).join('');

    const entregaSelecionada =
        emAndamento.find(item => item.id_entrega === ativaId) || emAndamento[0];

    renderizarEtapasAcompanhamento(entregaSelecionada);

    if (!elemento('sub-vendor-track')?.hidden) {
        montarMiniMapasRota(emAndamento);
    }
}

// =====================================
// PAINEL DA EMPRESA
// =====================================

function renderizarEntregasEmpresa(entregas) {
    entregasEmpresaAtuais = entregas || [];

    const ativas = entregasEmpresaAtuais.filter(
        item => isEntregaEmAndamento(item.status)
    );

    const pendentesCount = ativas.filter(
        item => normalizarStatus(item.status) === 'pendente'
    ).length;

    const transitoCount = ativas.filter(item =>
        ['aceita', 'em_andamento'].includes(normalizarStatus(item.status))
    ).length;

    const hoje = new Date().toLocaleDateString('pt-BR');

    const concluidasHojeCount = entregasEmpresaAtuais.filter(item => {
        if (normalizarStatus(item.status) !== 'concluida') return false;

        const conclusao = paraData(item.data_conclusao);

        return conclusao ? conclusao.toLocaleDateString('pt-BR') === hoje : false;
    }).length;

    if (elemento('stat-pending')) {
        elemento('stat-pending').textContent = String(pendentesCount);
    }

    if (elemento('stat-transit')) {
        elemento('stat-transit').textContent = String(transitoCount);
    }

    if (elemento('stat-completed')) {
        elemento('stat-completed').textContent = String(concluidasHojeCount);
    }

    const listaEl = elemento('vendor-delivery-list');

    if (listaEl) {
        if (!ativas.length) {
            listaEl.innerHTML = `
                <article class="glass-panel delivery-item">
                    <div class="del-info">
                        <h3>Nenhuma entrega cadastrada</h3>
                        <p>Suas solicitações aparecerão aqui quando forem cadastradas.</p>
                    </div>
                </article>
            `;

        } else {
            listaEl.innerHTML = ativas.map(entrega => {
                const id = escaparHTML(entrega.id_entrega);

                const entregadorTxt = entrega.entregador_nome
                    ? `${escaparHTML(entrega.entregador_nome)}${
                        entrega.entregador_telefone
                            ? ` — ${escaparHTML(entrega.entregador_telefone)}`
                            : ''
                    }`
                    : 'Aguardando entregador';

                return `
                    <article class="glass-panel delivery-item">

                        <div class="del-info">

                            <h3>Entrega ${escaparHTML(rotuloEntrega(entrega))}</h3>

                            ${renderizarPrecoDestaqueHTML(entrega)}

                            <p><strong>Status:</strong> ${escaparHTML(formatarStatus(entrega.status))}</p>

                            <p><strong>Retirada:</strong> ${escaparHTML(entrega.endereco_coleta || '-')}</p>

                            <p><strong>Destino:</strong> ${escaparHTML(entrega.endereco_destino || '-')}</p>

                            ${entrega.descricao ? `<p><strong>Descrição:</strong> ${escaparHTML(entrega.descricao)}</p>` : ''}

                            ${renderizarPrecoEntregaHTML(entrega)}

                            <p><strong>Solicitada em:</strong> ${escaparHTML(obterData(entrega.data_solicitacao))}</p>

                            <p><strong>Entregador:</strong> ${entregadorTxt}</p>

                        </div>

                        <div class="del-actions" style="display:flex;gap:10px;flex-wrap:wrap;">

                            <button type="button" class="btn-primary"
                                onclick="acompanharEntrega('${id}')">
                                Acompanhar
                            </button>

                            ${entrega.id_entregador ? `
                                <button type="button" class="btn-glass"
                                    onclick="abrirChatEntrega('${id}')">
                                    Chat
                                </button>
                            ` : ''}

                        </div>

                    </article>
                `;
            }).join('');
        }
    }

    if (
        elemento('sub-vendor-track') &&
        !elemento('sub-vendor-track').hidden
    ) {
        renderizarAcompanhamentoEmpresa(
            entregasEmpresaAtuais,
            entregaAcompanhamentoId
        );
    }
}

// =====================================
// ENTREGAS DO ENTREGADOR
// =====================================

function renderizarEntregasMotorista(entregas) {
    const listaEl = elemento('driver-delivery-list');

    if (!listaEl) return;

    const visiveis = (entregas || []).filter(
        item => isEntregaEmAndamento(item.status)
    );

    if (!visiveis.length) {
        listaEl.innerHTML = `
            <article class="glass-panel delivery-item">
                <div class="del-info">
                    <h3>Nenhuma entrega disponível</h3>
                    <p>Novas solicitações aparecerão aqui quando estiverem disponíveis.</p>
                </div>
            </article>
        `;

        return;
    }

    listaEl.innerHTML = visiveis.map(entrega => {
        const st = normalizarStatus(entrega.status);
        const id = escaparHTML(entrega.id_entrega);
        const minha = entrega.id_entregador === currentUser?.uid;

        let botoesAcao = '';

        if (st === 'pendente' && !entrega.id_entregador) {
            botoesAcao += `
                <button type="button" class="btn-primary"
                    onclick="aceitarEntrega('${id}')">
                    Aceitar entrega
                </button>
            `;

        } else if (minha) {
            if (st === 'aceita') {
                botoesAcao += `
                    <button type="button" class="btn-primary"
                        onclick="atualizarStatusEntrega('${id}', 'em_andamento')">
                        Iniciar entrega
                    </button>
                `;
            }

            if (st === 'aceita' || st === 'em_andamento') {
                botoesAcao += `
                    <button type="button" class="btn-glass"
                        onclick="abrirChatEntrega('${id}')">
                        Chat
                    </button>
                    <button type="button" class="btn-glass"
                        onclick="concluirEntrega('${id}')">
                        Concluir entrega
                    </button>
                `;
            }
        }

        return `
            <article class="glass-panel delivery-item">

                <div class="del-info">

                    <h3>Entrega ${escaparHTML(rotuloEntrega(entrega))}</h3>

                    ${renderizarPrecoDestaqueHTML(entrega)}

                    <p><strong>Empresa:</strong> ${escaparHTML(entrega.empresa_nome || '-')}</p>

                    <p><strong>Status:</strong> ${escaparHTML(formatarStatus(entrega.status))}</p>

                    <p><strong>Retirada:</strong> ${escaparHTML(entrega.endereco_coleta || '-')}</p>

                    <p><strong>Destino:</strong> ${escaparHTML(entrega.endereco_destino || '-')}</p>

                    ${renderizarPrecoEntregaHTML(entrega)}

                    <p><strong>Veículo:</strong> ${escaparHTML(entrega.tipo_veiculo || '-')}</p>

                    ${
                        entrega.descricao
                            ? `<p><strong>Descrição:</strong> ${escaparHTML(entrega.descricao)}</p>`
                            : ''
                    }

                </div>

                <div class="del-actions" style="display:flex;gap:10px;flex-wrap:wrap;">
                    ${botoesAcao}
                </div>

            </article>
        `;
    }).join('');
}

// =====================================
// MUDANÇA DE STATUS
// Atualiza entrega e grava a linha em historico_status
// na mesma transação.
// =====================================

async function alterarStatus(idEntrega, novoStatus, mensagemSucesso) {
    if (deliveryActionPending || !idEntrega || !usuarioAutenticado()) return;

    if (currentRole !== 'driver' || !STATUS_ENTREGA.includes(novoStatus)) {
        exibirFeedback('app-feedback', 'Ação não permitida.');
        return;
    }

    deliveryActionPending = true;
    limparFeedback('app-feedback');

    try {
        const entregaRef = db.collection(COL.entrega).doc(idEntrega);
        const historicoRef = db.collection(COL.historico).doc();

        await db.runTransaction(async transaction => {
            const snap = await transaction.get(entregaRef);

            if (!snap.exists) {
                throw new Error('Entrega não encontrada.');
            }

            const dados = snap.data();
            const statusAtual = normalizarStatus(dados.status);

            const alteracoes = { status: novoStatus };

            if (novoStatus === 'aceita') {
                if (statusAtual !== 'pendente' || dados.id_entregador) {
                    throw new Error('Esta entrega já foi aceita ou não está disponível.');
                }

                alteracoes.id_entregador = currentUser.uid;
                alteracoes.data_aceite = timestampServidor();

            } else if (novoStatus === 'em_andamento') {
                if (dados.id_entregador !== currentUser.uid) {
                    throw new Error('Você não é o responsável por esta entrega.');
                }

                if (statusAtual !== 'aceita') {
                    throw new Error('Somente entregas aceitas podem ser iniciadas.');
                }

            } else if (novoStatus === 'concluida') {
                if (dados.id_entregador !== currentUser.uid) {
                    throw new Error('Você não é o responsável por esta entrega.');
                }

                if (statusAtual !== 'em_andamento' && statusAtual !== 'aceita') {
                    throw new Error('Esta entrega não pode ser concluída neste momento.');
                }

                alteracoes.data_conclusao = timestampServidor();

            } else {
                throw new Error('Ação não permitida.');
            }

            transaction.update(entregaRef, alteracoes);

            transaction.set(historicoRef, {
                id_historico: historicoRef.id,
                id_entrega: idEntrega,
                status_anterior: dados.status,
                status_novo: novoStatus,
                data_evento: timestampServidor()
            });
        });

        exibirFeedback('app-feedback', mensagemSucesso, 'success');

    } catch (error) {
        console.error('Erro ao alterar status:', error);

        exibirFeedback(
            'app-feedback',
            error.message || 'Não foi possível atualizar a entrega.'
        );

    } finally {
        deliveryActionPending = false;
    }
}

function aceitarEntrega(idEntrega) {
    return alterarStatus(
        idEntrega,
        'aceita',
        'Entrega aceita com sucesso! Seus dados foram enviados à empresa.'
    );
}

function atualizarStatusEntrega(idEntrega, novoStatus) {
    if (novoStatus !== 'em_andamento') {
        exibirFeedback('app-feedback', 'Ação não permitida.');
        return Promise.resolve();
    }

    return alterarStatus(idEntrega, 'em_andamento', 'Entrega iniciada com sucesso!');
}

function concluirEntrega(idEntrega) {
    const confirmar = window.confirm(
        'Deseja realmente registrar esta entrega como concluída?'
    );

    if (!confirmar) return Promise.resolve();

    return alterarStatus(idEntrega, 'concluida', 'Entrega concluída com sucesso!');
}

// =====================================
// HISTÓRICO (entregas com status 'concluida')
// =====================================

function renderizarHistorico(entregas) {
    const listaEl = elemento('history-delivery-list');

    if (!listaEl) return;

    const concluidas = (entregas || [])
        .filter(item => normalizarStatus(item.status) === 'concluida')
        .sort((a, b) =>
            obterMilissegundos(b.data_conclusao || b.data_solicitacao) -
            obterMilissegundos(a.data_conclusao || a.data_solicitacao)
        );

    if (!concluidas.length) {
        listaEl.innerHTML = `
            <article class="glass-panel delivery-item">
                <div class="del-info">
                    <h3>Nenhuma entrega no histórico</h3>
                    <p>As entregas concluídas aparecerão aqui.</p>
                </div>
            </article>
        `;

        return;
    }

    listaEl.innerHTML = concluidas.map(entrega => `
        <article class="glass-panel delivery-item">

            <div class="del-info">

                <h3>Entrega ${escaparHTML(rotuloEntrega(entrega))}</h3>

                <p><strong>Destino:</strong> ${escaparHTML(entrega.endereco_destino || '-')}</p>

                ${renderizarPrecoEntregaHTML(entrega)}

                <p><strong>Entregador:</strong> ${escaparHTML(entrega.entregador_nome || '-')}</p>

                <p><strong>Solicitada em:</strong> ${escaparHTML(obterData(entrega.data_solicitacao))}</p>

                <p><strong>Aceita em:</strong> ${escaparHTML(obterData(entrega.data_aceite))}</p>

                <p><strong>Concluída em:</strong> ${escaparHTML(obterData(entrega.data_conclusao))}</p>

            </div>

        </article>
    `).join('');
}

// =====================================
// CHAT ENTRE EMPRESA E ENTREGADOR
// Coleção: chat_mensagens
// Integrado ao HTML existente (#sub-chat, #chat-messages, #chat-input, #chat-form)
// =====================================

function entregadoresAtualizarLista(lista) {
    entregasMotoristaAtuais = lista || [];
}

function pararChat() {
    pararListener(unsubscribeChat);
    unsubscribeChat = null;
    chatRenderToken++;
}

function obterEntregasComChat() {
    const base = currentRole === 'vendor'
        ? entregasEmpresaAtuais
        : entregasMotoristaAtuais;

    return (base || []).filter(item => {
        if (!item.id_entregador) return false;
        if (currentRole === 'driver' && item.id_entregador !== currentUser?.uid) {
            return false;
        }
        return isEntregaEmAndamento(item.status);
    });
}

function garantirEstruturaChat() {
    const section = elemento('sub-chat');
    if (!section) return null;

    const container = section.querySelector('.chat-container');
    const header = section.querySelector('.chat-header');

    if (container && header && !elemento('chat-delivery-selector-bar')) {
        const bar = document.createElement('div');
        bar.id = 'chat-delivery-selector-bar';
        bar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;';
        header.insertAdjacentElement('afterend', bar);
    }

    return section;
}

function abrirChatEntrega(idEntrega) {
    if (!idEntrega) return;
    chatEntregaAtivaId = idEntrega;
    navigateApp('sub-chat');
}

function selecionarConversaChat(idEntrega) {
    if (!idEntrega) return;
    chatEntregaAtivaId = idEntrega;
    renderizarListaChats();
}

function renderizarListaChats() {
    garantirEstruturaChat();

    const barEl = elemento('chat-delivery-selector-bar');
    const titleEl = elemento('chat-heading') || elemento('chat-active-title');
    const subEl = elemento('chat-subtitle') || elemento('chat-active-subtitle');
    const boxEl = elemento('chat-messages') || elemento('chat-messages-box');
    const inputEl = elemento('chat-input') || elemento('chat-message-input');
    const sendBtn = elemento('chat-form')?.querySelector('button[type="submit"]') || elemento('chat-send-btn');

    if (!boxEl) return;

    const disponiveis = obterEntregasComChat();

    if (!disponiveis.length) {
        pararChat();
        chatEntregaAtivaId = null;

        if (barEl) barEl.innerHTML = '';

        if (titleEl) titleEl.textContent = 'Nenhuma conversa ativa';
        if (subEl) {
            subEl.textContent = currentRole === 'vendor'
                ? 'Assim que um entregador aceitar uma solicitação, o chat será liberado aqui.'
                : 'Aceite uma entrega para conversar com a empresa.';
        }

        boxEl.innerHTML = `
            <p class="empty-track-msg" style="text-align:center;opacity:0.75;margin:auto;">
                Nenhuma entrega aceita ou em trânsito disponível para chat no momento.
            </p>
        `;

        if (inputEl) {
            inputEl.value = '';
            inputEl.disabled = true;
            inputEl.placeholder = 'Aguardando entrega ativa para conversar...';
        }
        if (sendBtn) sendBtn.disabled = true;
        return;
    }

    if (!disponiveis.some(item => item.id_entrega === chatEntregaAtivaId)) {
        chatEntregaAtivaId = disponiveis[0].id_entrega;
    }

    if (barEl) {
        if (disponiveis.length > 1) {
            barEl.hidden = false;
            barEl.innerHTML = disponiveis.map(entrega => {
                const id = escaparHTML(entrega.id_entrega);
                const ativa = entrega.id_entrega === chatEntregaAtivaId;
                const contato = currentRole === 'vendor'
                    ? (entrega.entregador_nome || 'Entregador')
                    : (entrega.empresa_nome || 'Empresa');

                return `
                    <button type="button"
                        class="${ativa ? 'btn-primary' : 'btn-glass'}"
                        aria-pressed="${String(ativa)}"
                        onclick="selecionarConversaChat('${id}')"
                        style="padding:6px 12px;font-size:0.85rem;">
                        ${escaparHTML(rotuloEntrega(entrega))} • ${escaparHTML(contato)}
                    </button>
                `;
            }).join('');
        } else {
            barEl.hidden = true;
            barEl.innerHTML = '';
        }
    }

    const entregaAtiva = disponiveis.find(item => item.id_entrega === chatEntregaAtivaId);
    if (!entregaAtiva) return;

    const nomeContato = currentRole === 'vendor'
        ? `${entregaAtiva.entregador_nome || 'Entregador'}${entregaAtiva.entregador_telefone ? ` (${entregaAtiva.entregador_telefone})` : ''}`
        : (entregaAtiva.empresa_nome || 'Empresa');

    if (titleEl) {
        titleEl.textContent = `Entrega ${rotuloEntrega(entregaAtiva)} — ${nomeContato}`;
    }
    if (subEl) {
        subEl.textContent = `${formatarStatus(entregaAtiva.status)} • ${entregaAtiva.endereco_coleta || '-'} → ${entregaAtiva.endereco_destino || '-'}`;
    }
    if (inputEl) {
        inputEl.disabled = false;
        inputEl.placeholder = 'Digite sua mensagem...';
    }
    if (sendBtn) sendBtn.disabled = false;

    observarMensagensChat(entregaAtiva.id_entrega);
}

function observarMensagensChat(idEntrega) {
    pararChat();

    const token = ++chatRenderToken;
    const boxEl = elemento('chat-messages') || elemento('chat-messages-box');

    if (boxEl) {
        boxEl.innerHTML = `<p class="empty-track-msg" style="text-align:center;opacity:0.75;margin:auto;">Carregando mensagens...</p>`;
    }

    unsubscribeChat = db.collection(COL.chat)
        .where('id_entrega', '==', idEntrega)
        .onSnapshot(snapshot => {
            if (token !== chatRenderToken) return;

            const mensagens = snapshot.docs
                .map(doc => ({ id_mensagem: doc.id, ...doc.data() }))
                .sort((a, b) =>
                    obterMilissegundos(a.data_envio) - obterMilissegundos(b.data_envio)
                );

            renderizarMensagensChat(mensagens);
        }, error => {
            console.error('Erro ao carregar mensagens do chat:', error);
            exibirFeedback('app-feedback', 'Erro ao carregar mensagens: ' + error.message);
            if (boxEl) {
                boxEl.innerHTML = `<p class="empty-track-msg">Não foi possível carregar as mensagens.</p>`;
            }
        });
}

function renderizarMensagensChat(mensagens) {
    const boxEl = elemento('chat-messages') || elemento('chat-messages-box');
    if (!boxEl) return;

    if (!mensagens.length) {
        boxEl.innerHTML = `
            <p class="empty-track-msg" style="text-align:center;opacity:0.75;margin:auto;">
                Nenhuma mensagem ainda. Envie a primeira mensagem abaixo.
            </p>
        `;
        return;
    }

    boxEl.innerHTML = mensagens.map(msg => {
        const minha = msg.remetente_uid === currentUser?.uid;
        const autor = minha
            ? 'Você'
            : (msg.remetente_nome || (msg.remetente_role === 'vendor' ? 'Empresa' : 'Entregador'));

        return `
            <div class="chat-message ${minha ? 'sent' : 'received'}">
                <div>${escaparHTML(msg.texto || '')}</div>
                <span class="chat-message-meta">
                    ${escaparHTML(autor)} • ${escaparHTML(obterData(msg.data_envio))}
                </span>
            </div>
        `;
    }).join('');

    boxEl.scrollTop = boxEl.scrollHeight;
}

function sendChatMessage(event) {
    if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
    }
    return enviarMensagemChat();
}

async function enviarMensagemChat() {
    if (chatEnviando) return;

    if (!usuarioAutenticado()) {
        exibirFeedback('app-feedback', 'Você precisa estar logado para enviar mensagens.');
        return;
    }

    const inputEl = elemento('chat-input') || elemento('chat-message-input');
    const sendBtn = elemento('chat-form')?.querySelector('button[type="submit"]') || elemento('chat-send-btn');
    const texto = inputEl?.value.trim() || '';

    if (!texto) return;

    if (texto.length > 500) {
        exibirFeedback('app-feedback', 'A mensagem aceita no máximo 500 caracteres.');
        return;
    }

    const disponiveis = obterEntregasComChat();

    if (!chatEntregaAtivaId && disponiveis.length) {
        chatEntregaAtivaId = disponiveis[0].id_entrega;
    }

    const entregaValida = disponiveis.some(
        item => item.id_entrega === chatEntregaAtivaId
    );

    if (!entregaValida) {
        exibirFeedback(
            'app-feedback',
            'O chat só fica disponível quando a entrega foi aceita por um entregador e ainda não foi concluída.'
        );
        return;
    }

    chatEnviando = true;
    if (sendBtn) sendBtn.disabled = true;

    try {
        const msgRef = db.collection(COL.chat).doc();

        await msgRef.set({
            id_mensagem: msgRef.id,
            id_entrega: chatEntregaAtivaId,
            remetente_uid: currentUser.uid,
            remetente_role: currentRole,
            remetente_nome: nomeUsuario(),
            texto,
            data_envio: timestampServidor()
        });

        if (inputEl) {
            inputEl.value = '';
            inputEl.focus();
        }
    } catch (error) {
        console.error('Erro ao enviar mensagem:', error);
        exibirFeedback('app-feedback', 'Erro ao enviar mensagem: ' + error.message);
    } finally {
        chatEnviando = false;
        if (sendBtn) sendBtn.disabled = false;
    }
}

// =====================================
// LOGOUT
// =====================================

async function logout() {
    limparMiniMapas();
    removerMapaPreview();

    pararObservacaoEntregas();
    pararChat();

    entregasEmpresaAtuais = [];
    entregasMotoristaAtuais = [];
    entregaAcompanhamentoId = null;
    chatEntregaAtivaId = null;
    perfilCache.clear();

    currentUser = null;
    currentUserData = null;

    closeMobileMenu();

    try {
        await auth.signOut();
    } catch (error) {
        console.error('Erro ao sair:', error);

        exibirFeedback('auth-feedback', 'Não foi possível encerrar a sessão.');
    }

    const app = elemento('view-app');
    const login = elemento('view-login');

    if (app) app.hidden = true;
    if (login) login.hidden = false;

    showAuthForm('login');
}

// =====================================
// INICIALIZAÇÃO
// =====================================

document.addEventListener('DOMContentLoaded', () => {
    iniciarAutenticacao();

    ['pickup', 'delivery'].forEach(prefixo => {
        elemento(`${prefixo}-cep`)?.addEventListener('input', () => tratarCEP(prefixo));

        elemento(`${prefixo}-number`)?.addEventListener('input', () => {
            atualizarEnderecoDoCEP(prefixo);
            atualizarPreviaPreco();
        });
    });

    ['pickup-address', 'delivery-address'].forEach(id => {
        const el = elemento(id);

        if (el) {
            el.addEventListener('input', atualizarPreviaPreco);
            el.addEventListener('change', atualizarPreviaPreco);
        }
    });

    const formularioEntrega = elemento('new-delivery-form');

    if (formularioEntrega) {
        formularioEntrega.addEventListener('submit', event => {
            event.preventDefault();
            publishDelivery();
        });
    }

    const backdrop = elemento('sidebar-backdrop');

    if (backdrop) {
        backdrop.addEventListener('click', closeMobileMenu);
    }
});
