import http from 'node:http';
import {
    Client, Events, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
    EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags
} from 'discord.js';
import config from './config.js';
import db from './db.js';
import * as bolao from './bolao.js';
import { textoRegras } from './pontos.js';
import * as zap from './zap.js';
import * as aovivo from './aovivo.js';
import { rodarMonitor, textoStatus } from './monitor.js';
import { paginaStatus, dadosStatus } from './status.js';
import { verificarBackup, listarBackups } from './backup.js';
import { identificarTime, listaTimes } from './times.js';

const COR = 0x1f8b4c;
const fuso = 'America/Sao_Paulo';
const fmtData = iso => new Date(iso).toLocaleString('pt-BR', {
    timeZone: fuso, weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
});
const ts = iso => `<t:${Math.floor(new Date(iso).getTime() / 1000)}:f>`;
const placar = j => (j.gols_casa != null ? `${j.casa} **${j.gols_casa} x ${j.gols_fora}** ${j.fora}` : `${j.casa} x ${j.fora}`);
const medalha = i => ['🥇', '🥈', '🥉'][i] ?? `**${i + 1}.**`;
const efemero = { flags: MessageFlags.Ephemeral };

// ---------- Comandos ----------
const comandos = [
    new SlashCommandBuilder().setName('jogos').setDescription('Mostra os jogos de uma rodada do Brasileirão.')
        .addIntegerOption(o => o.setName('rodada').setDescription('Número da rodada (padrão: rodada atual)').setMinValue(1).setMaxValue(38)),
    new SlashCommandBuilder().setName('palpitar').setDescription('Escolhe um jogo numa lista e manda seu palpite.'),
    new SlashCommandBuilder().setName('palpite').setDescription('Palpite rápido num jogo.')
        .addStringOption(o => o.setName('jogo').setDescription('Comece a digitar o nome de um time').setRequired(true).setAutocomplete(true))
        .addIntegerOption(o => o.setName('casa').setDescription('Gols do mandante').setRequired(true).setMinValue(0).setMaxValue(20))
        .addIntegerOption(o => o.setName('fora').setDescription('Gols do visitante').setRequired(true).setMinValue(0).setMaxValue(20)),
    new SlashCommandBuilder().setName('apagarpalpite').setDescription('Apaga um palpite seu (só antes do jogo começar).')
        .addStringOption(o => o.setName('jogo').setDescription('Jogo do palpite').setRequired(true).setAutocomplete(true)),
    new SlashCommandBuilder().setName('meuspalpites').setDescription('Mostra seus palpites e pontos numa rodada.')
        .addIntegerOption(o => o.setName('rodada').setDescription('Número da rodada (padrão: rodada atual)').setMinValue(1).setMaxValue(38)),
    new SlashCommandBuilder().setName('ranking').setDescription('Ranking do bolão (geral ou de uma rodada).')
        .addIntegerOption(o => o.setName('rodada').setDescription('Só uma rodada (deixe vazio para o geral)').setMinValue(1).setMaxValue(38)),
    new SlashCommandBuilder().setName('regras').setDescription('Como funciona a pontuação do bolão.'),
    new SlashCommandBuilder().setName('tabela').setDescription('Classificação do Brasileirão Série A.'),
    new SlashCommandBuilder().setName('rodada').setDescription('Jogos e resultados de uma rodada do Brasileirão.')
        .addIntegerOption(o => o.setName('numero').setDescription('Número da rodada (padrão: atual)').setMinValue(1).setMaxValue(38)),
    new SlashCommandBuilder().setName('meutime').setDescription('Escolhe seu time para receber aviso de gol e fim de jogo.')
        .addStringOption(o => o.setName('time').setDescription('Seu time (ou "nenhum" para parar os avisos)').setRequired(true).setAutocomplete(true)),
    new SlashCommandBuilder().setName('torcidas').setDescription('Quem já escolheu o time do coração (e recebe aviso de gol).'),
    new SlashCommandBuilder().setName('status').setDescription('Mostra se os bots do Regresso estão no ar.'),
    new SlashCommandBuilder().setName('zap').setDescription('Gera um código para ligar seu WhatsApp ao Discord (notas e bolão pelo Zap).'),
    new SlashCommandBuilder().setName('wrapped').setDescription('Regresso Wrapped: a retrospectiva do ano (sua ou de outra pessoa).')
        .addUserOption(o => o.setName('pessoa').setDescription('De quem (padrão: você)'))
        .addBooleanOption(o => o.setName('grupo').setDescription('Mostrar a do grupo inteiro'))
].map(c => c.toJSON());

async function registrarComandos() {
    const rest = new REST({ version: '10' }).setToken(config.token);
    // Usa o ID da aplicação do próprio token (evita CLIENT_ID trocado no .env)
    const appId = client.application?.id ?? config.clientId;
    if (config.clientId && config.clientId !== appId) {
        console.warn(`CLIENT_ID do .env (${config.clientId}) não é deste bot; usando ${appId}.`);
    }
    const rota = config.guildId
        ? Routes.applicationGuildCommands(appId, config.guildId)
        : Routes.applicationCommands(appId);
    // Proteção: se o token for de outro bot (com comandos que não são do bolão), não sobrescreve nada.
    const existentes = await rest.get(rota);
    const nossos = new Set(comandos.map(c => c.name));
    // Comandos que já foram do bolão e mudaram para o Anti Janja (21/11/2026): podem ser apagados daqui
    const mudaram = new Set(['sorteio', 'enquete', 'meme', 'Print', 'lembrar', 'lembretes', 'cancelarlembrete', 'gratis', 'avisos']);
    const alheios = existentes.filter(c => !nossos.has(c.name) && !mudaram.has(c.name));
    if (alheios.length) {
        throw new Error(`este token parece ser de outro bot (comandos: ${alheios.map(c => '/' + c.name).join(', ')}). ` +
            'Use o token e o CLIENT_ID do bot do bolão no .bolao.env.');
    }
    await rest.put(rota, { body: comandos });
    console.log(`Comandos registrados (${config.guildId ? 'no servidor' : 'globais'}).`);
}

// ---------- Telas ----------
function embedRodada(rodada, userId) {
    const jogos = bolao.palpitesDoUsuarioNaRodada(userId, rodada);
    if (!jogos.length) return new EmbedBuilder().setColor(COR).setDescription(`Não encontrei jogos da rodada ${rodada}.`);
    const linhas = jogos.map(j => {
        const via = j.origem === 'zap' ? ' 📱' : '';
        const meu = j.p_casa != null ? ` · seu palpite: ${j.p_casa}x${j.p_fora}${via}${j.pontos != null ? ` (**${j.pontos} pts**)` : ''}` : '';
        const estado = j.status === 'FINISHED' ? '✅' : ['IN_PLAY', 'PAUSED'].includes(j.status) ? '🔴' :
            ['POSTPONED', 'SUSPENDED', 'CANCELLED'].includes(j.status) ? '⏸️' : (bolao.aberto(j) ? '🟢' : '🔒');
        return `${estado} ${placar(j)} — ${ts(j.data_utc)}${meu}`;
    });
    return new EmbedBuilder().setColor(COR).setTitle(`⚽ Brasileirão — Rodada ${rodada}`)
        .setDescription(linhas.join('\n'))
        .setFooter({ text: '🟢 aberto · 🔒 fechado · 🔴 ao vivo · ✅ encerrado · 📱 palpite feito pelo Zap · /palpitar · /apagarpalpite' });
}

function embedRanking(rodada = null) {
    const lista = bolao.ranking(rodada);
    const titulo = rodada ? `🏆 Ranking da rodada ${rodada}` : '🏆 Ranking geral do bolão';
    if (!lista.length) return new EmbedBuilder().setColor(COR).setTitle(titulo).setDescription('Ninguém pontuou ainda.');
    return new EmbedBuilder().setColor(COR).setTitle(titulo).setDescription(
        lista.map((r, i) => `${medalha(i)} <@${r.user_id}> — **${r.pontos} pts** · ${r.exatos} na mosca · ${r.jogos} jogos`).join('\n'));
}

function embedTabela() {
    const t = bolao.tabela();
    if (!t.length) return new EmbedBuilder().setColor(COR).setDescription('Ainda não carreguei a tabela. Tente em alguns minutos.');
    const pad = (v, n) => String(v).padStart(n);
    const linhas = t.map(l => `${pad(l.posicao, 2)} ${l.time.slice(0, 14).padEnd(14)} ${pad(l.pontos, 3)} ${pad(l.jogos, 3)} ${pad(l.vitorias, 3)} ${pad((l.saldo > 0 ? '+' : '') + l.saldo, 4)}`);
    return new EmbedBuilder().setColor(COR).setTitle('🏆 Brasileirão Série A — Classificação')
        .setDescription('```\n # Time             P   J   V   SG\n' + linhas.join('\n') + '\n```')
        .setFooter({ text: 'Atualiza a cada 10 minutos' });
}

function menuJogosAbertos() {
    const jogos = bolao.jogosAbertos(25);
    if (!jogos.length) return null;
    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('palpitar_select').setPlaceholder('Escolha o jogo')
            .addOptions(jogos.map(j => ({
                label: `${j.casa} x ${j.fora}`.slice(0, 100),
                description: `Rodada ${j.rodada} · ${fmtData(j.data_utc)}`.slice(0, 100),
                value: String(j.id)
            }))));
}

function modalPalpite(j, atual) {
    const campo = (id, rotulo, valor) => {
        const input = new TextInputBuilder().setCustomId(id).setLabel(rotulo.slice(0, 45))
            .setStyle(TextInputStyle.Short).setMinLength(1).setMaxLength(2).setRequired(true).setPlaceholder('0');
        if (valor != null) input.setValue(String(valor));
        return new ActionRowBuilder().addComponents(input);
    };
    return new ModalBuilder().setCustomId(`palpite_modal:${j.id}`).setTitle(`${j.casa} x ${j.fora}`.slice(0, 45))
        .addComponents(campo('casa', `Gols ${j.casa}`, atual?.gols_casa), campo('fora', `Gols ${j.fora}`, atual?.gols_fora));
}

async function responderPalpite(interaction, jogoId, casa, fora) {
    if (![casa, fora].every(n => Number.isInteger(n) && n >= 0 && n <= 20)) {
        return interaction.reply({ ...efemero, content: 'Use números inteiros de 0 a 20.' });
    }
    const r = bolao.salvarPalpite(jogoId, interaction.user, casa, fora);
    if (!r.ok) return interaction.reply({ ...efemero, content: `❌ ${r.motivo}` });
    const menu = menuJogosAbertos();
    return interaction.reply({
        ...efemero,
        content: `✅ Palpite salvo: **${r.jogo.casa} ${casa} x ${fora} ${r.jogo.fora}** (${ts(r.jogo.data_utc)}). Pode mudar até o apito inicial.` +
            (menu ? '\nQuer palpitar em outro jogo?' : ''),
        components: menu ? [menu] : []
    });
}

// ---------- Discord ----------
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on(Events.InteractionCreate, async interaction => {
    try {
        if (interaction.isAutocomplete() && interaction.commandName === 'meutime') {
            const t = interaction.options.getFocused().toLowerCase();
            const opcoes = [{ key: 'nenhum', nome: 'Nenhum (parar avisos)' }, ...listaTimes()]
                .filter(x => x.nome.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(t.normalize('NFD').replace(/[\u0300-\u036f]/g, '')))
                .slice(0, 25);
            return interaction.respond(opcoes.map(x => ({ name: x.nome, value: x.key })));
        }

        if (interaction.isAutocomplete() && interaction.commandName === 'apagarpalpite') {
            return interaction.respond(bolao.palpitesAbertos(interaction.user.id).map(j => ({
                name: `${j.casa} ${j.p_casa} x ${j.p_fora} ${j.fora} — ${fmtData(j.data_utc)}`.slice(0, 100),
                value: String(j.id)
            })));
        }

        if (interaction.isAutocomplete() && interaction.commandName === 'palpite') {
            const texto = interaction.options.getFocused();
            return interaction.respond(bolao.jogosAbertos(25, texto).map(j => ({
                name: `${j.casa} x ${j.fora} — R${j.rodada} ${fmtData(j.data_utc)}`.slice(0, 100),
                value: String(j.id)
            })));
        }

        if (interaction.isChatInputCommand()) {
            const rodadaOpt = interaction.options.getInteger('rodada');
            switch (interaction.commandName) {
                case 'jogos': {
                    const rodada = rodadaOpt ?? bolao.rodadaAtual();
                    if (rodada == null) return interaction.reply({ ...efemero, content: 'Ainda não carreguei os jogos. Tente em alguns minutos.' });
                    return interaction.reply({ embeds: [embedRodada(rodada, interaction.user.id)] });
                }
                case 'palpitar': {
                    const menu = menuJogosAbertos();
                    if (!menu) return interaction.reply({ ...efemero, content: 'Não há jogos abertos para palpite agora.' });
                    return interaction.reply({ ...efemero, content: 'Escolha o jogo:', components: [menu] });
                }
                case 'palpite': {
                    const id = Number(interaction.options.getString('jogo'));
                    return responderPalpite(interaction, id, interaction.options.getInteger('casa'), interaction.options.getInteger('fora'));
                }
                case 'apagarpalpite': {
                    const r = bolao.apagarPalpite(Number(interaction.options.getString('jogo')), interaction.user.id);
                    return interaction.reply({ ...efemero, content: r.ok ? `🗑️ Palpite apagado: **${r.jogo.casa} x ${r.jogo.fora}**.` : `❌ ${r.motivo}` });
                }
                case 'meuspalpites': {
                    const rodada = rodadaOpt ?? bolao.rodadaAtual();
                    if (rodada == null) return interaction.reply({ ...efemero, content: 'Ainda não carreguei os jogos.' });
                    return interaction.reply({ ...efemero, embeds: [embedRodada(rodada, interaction.user.id)] });
                }
                case 'ranking':
                    return interaction.reply({ embeds: [embedRanking(rodadaOpt)] });
                case 'zap': {
                    const codigo = zap.gerarCodigo(interaction.user.id, interaction.user.username);
                    const ja = zap.vinculado(interaction.user.id) ? '\n(Você já tem um Zap vinculado; isso adiciona ou troca o número.)' : '';
                    return interaction.reply({ ...efemero, content:
                        `📱 Mande no grupo do Regresso no WhatsApp:\n\n**!vincular ${codigo}**\n\nO código vale 10 minutos. ` +
                        `Depois disso, suas notas de filmes/jogos e palpites pelo Zap contam no seu perfil do Discord.${ja}` });
                }
                case 'tabela':
                    return interaction.reply({ embeds: [embedTabela()] });
                case 'rodada': {
                    const rodada = interaction.options.getInteger('numero') ?? bolao.rodadaAtual();
                    if (rodada == null) return interaction.reply({ ...efemero, content: 'Ainda não carreguei os jogos.' });
                    return interaction.reply({ embeds: [embedRodada(rodada, interaction.user.id)] });
                }
                case 'meutime': {
                    const escolha = interaction.options.getString('time');
                    if (/^nenhum$/i.test(escolha)) {
                        aovivo.removerTime(interaction.user.id);
                        return interaction.reply({ ...efemero, content: '🔕 Pronto, você não recebe mais avisos de gol.' });
                    }
                    const time = listaTimes().find(t => t.key === escolha) || identificarTime(escolha);
                    if (!time) return interaction.reply({ ...efemero, content: 'Não reconheci esse time. Escolha um da lista.' });
                    aovivo.definirTime(interaction.user.id, time);
                    return interaction.reply({ ...efemero, content: `✅ Time do coração: **${time.nome}**. Você vai receber no privado os gols e o fim dos jogos dele (e, se vinculou o Zap, vai ser marcado no grupo).` });
                }
                case 'torcidas': {
                    const lista = db.prepare('SELECT discord_id, time_nome FROM times_favoritos ORDER BY time_nome').all();
                    if (!lista.length) {
                        return interaction.reply('Ninguém escolheu time ainda. Use `/meutime` (ou `!meutime` no Zap) pra receber aviso de gol do seu time.');
                    }
                    const porTime = new Map();
                    for (const r of lista) porTime.set(r.time_nome, [...(porTime.get(r.time_nome) ?? []), `<@${r.discord_id}>`]);
                    const linhas = [...porTime].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
                        .map(([time, gente]) => `**${time}** (${gente.length}): ${gente.join(', ')}`);
                    return interaction.reply({
                        embeds: [new EmbedBuilder().setColor(COR).setTitle(`⚽ Torcidas do Regresso — ${lista.length} pessoa(s)`)
                            .setDescription(linhas.join('\n').slice(0, 4000))
                            .setFooter({ text: 'Só jogos desses times geram aviso de gol. Escolha o seu com /meutime.' })],
                        allowedMentions: { parse: [] }
                    });
                }
                case 'wrapped': {
                    // As páginas e imagens são servidas pelo app do Zap, que lê todos os bancos
                    const base = process.env.WRAPPED_URL || 'https://zap.mrbnexus.com.br';
                    const v = new Date().toISOString().slice(0, 13);   // muda a cada hora: o Discord não reaproveita imagem velha
                    if (interaction.options.getBoolean('grupo')) {
                        return interaction.reply({ embeds: [new EmbedBuilder().setColor(COR).setTitle('🎁 Regresso Wrapped — o grupo')
                            .setURL(`${base}/wrapped`).setDescription(`[Abrir a retrospectiva completa](${base}/wrapped)`)
                            .setImage(`${base}/wrapped/grupo.png?v=${v}`)] });
                    }
                    const u = interaction.options.getUser('pessoa') ?? interaction.user;
                    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COR).setTitle(`🎁 Regresso Wrapped — ${u.displayName ?? u.username}`)
                        .setURL(`${base}/wrapped/${u.id}`)
                        .setDescription(`[Abrir a retrospectiva completa](${base}/wrapped/${u.id}) · [do grupo](${base}/wrapped)`)
                        .setImage(`${base}/wrapped/${u.id}.png?v=${v}`)] });
                }
                case 'status':
                    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COR).setTitle('🤖 Status dos bots')
                        .setDescription(`🟢 **Bolão** — ${client.user.tag} (este bot)\n${textoStatus()}`)
                        .setFooter({ text: `Checagem a cada 5 minutos · Último backup: ${listarBackups()[0]?.dia.split('-').reverse().join('/') ?? 'nenhum ainda'} (${listarBackups().length} guardados)` })] });
                case 'regras':
                    return interaction.reply({ embeds: [new EmbedBuilder().setColor(COR).setTitle('📜 Regras do bolão').setDescription(textoRegras)] });
            }
        }

        if (interaction.isStringSelectMenu() && interaction.customId === 'palpitar_select') {
            const j = bolao.jogo(Number(interaction.values[0]));
            if (!bolao.aberto(j)) return interaction.reply({ ...efemero, content: '❌ Esse jogo já fechou para palpites.' });
            return interaction.showModal(modalPalpite(j, bolao.palpite(j.id, interaction.user.id)));
        }

        if (interaction.isModalSubmit() && interaction.customId.startsWith('palpite_modal:')) {
            const id = Number(interaction.customId.split(':')[1]);
            const ler = campo => {
                const t = interaction.fields.getTextInputValue(campo).trim();
                return /^\d{1,2}$/.test(t) ? Number(t) : NaN;
            };
            return responderPalpite(interaction, id, ler('casa'), ler('fora'));
        }
    } catch (erro) {
        console.error('Erro na interação:', erro);
        const resp = { ...efemero, content: 'Deu erro aqui. Tenta de novo em instantes.' };
        if (interaction.isRepliable()) {
            if (interaction.replied || interaction.deferred) await interaction.followUp(resp).catch(() => {});
            else await interaction.reply(resp).catch(() => {});
        }
    }
});

// ---------- Sincronização e anúncios ----------
async function canal() {
    if (!config.canalId) return null;
    return client.channels.fetch(config.canalId).catch(() => null);
}

let sincronizando = false;
async function ciclo() {
    if (sincronizando) return;
    sincronizando = true;
    try {
        const { total, novos, rodadasFechadas } = await bolao.sincronizar();
        if (bolao.primeiraSincronizacao()) {
            console.log(`Primeira sincronização: ${total} jogos carregados.`);
            return;
        }
        const ch = await canal();

        for (const j of novos) {
            if (ch) {
                const pts = bolao.pontuadoresDoJogo(j.id).filter(p => p.pontos > 0);
                const quem = pts.length
                    ? pts.map(p => `<@${p.user_id}> ${p.gols_casa}x${p.gols_fora} → **${p.pontos}**`).join('\n')
                    : 'Ninguém pontuou nesse jogo.';
                await ch.send({
                    embeds: [new EmbedBuilder().setColor(COR).setTitle(`🏁 Fim de jogo — Rodada ${j.rodada}`)
                        .setDescription(`${placar(j)}\n\n${quem}`)],
                    allowedMentions: { parse: [] }
                }).catch(e => console.error('Falha ao anunciar resultado:', e.message));
            }
            bolao.marcarAnunciado(j.id);
        }

        for (const r of rodadasFechadas) {
            if (ch) {
                await ch.send({ content: `📣 **Rodada ${r} encerrada!**`, embeds: [embedRanking(r), embedRanking()], allowedMentions: { parse: [] } })
                    .catch(e => console.error('Falha ao anunciar ranking:', e.message));
            }
            bolao.marcarRodadaFechada(r);
        }

        const prox = bolao.rodadaParaLembrar(3);
        if (prox && ch) {
            const { jogos, usuarios } = bolao.semPalpite(prox);
            const cobranca = usuarios.length ? `\nAinda faltam palpites de: ${usuarios.map(u => `<@${u}>`).join(' ')}` : '';
            await ch.send({
                content: `⏰ Primeiro jogo ${ts(prox.data_utc)}: **${prox.casa} x ${prox.fora}**. ` +
                    `${jogos} jogo(s) hoje ainda aceitam palpite — use **/palpitar**.${cobranca}`,
                allowedMentions: { users: usuarios }
            }).catch(e => console.error('Falha ao lembrar:', e.message));
        }

        // Lembrete pessoal 1h antes, no privado, só pra quem participa e ainda não palpitou
        for (const { user_id, jogos } of bolao.lembretesUmaHora(60)) {
            const user = await client.users.fetch(user_id).catch(() => null);
            await user?.send(`⏰ Falta menos de 1 hora e você ainda não palpitou em:\n` +
                jogos.map(j => `• **${j.casa} x ${j.fora}** — ${ts(j.data_utc)}`).join('\n') +
                `\nUse **/palpitar** aqui no Discord ou **!palpite** no Zap.`).catch(() => {});
        }

        // Fim de temporada: campeão e pódio (uma vez por temporada)
        const encerrada = bolao.temporadaParaAnunciar();
        if (encerrada && ch) {
            const top = bolao.rankingTemporada(encerrada, 10);
            const linhas = top.map((r, i) => `${['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`} <@${r.user_id}> — **${r.pontos}** pts (${r.exatos} exato${r.exatos === 1 ? "" : "s"})`);
            await ch.send({
                content: `🏆 **Bolão ${encerrada} encerrado!** Parabéns, <@${top[0].user_id}>! 🎉`,
                embeds: [new EmbedBuilder().setColor(COR).setTitle(`Classificação final — ${encerrada}`).setDescription(linhas.join('\n'))],
                allowedMentions: { users: top.slice(0, 3).map(r => r.user_id) }
            }).catch(e => console.error('Falha ao anunciar campeão:', e.message));
        }

        // Temporada nova: aviso de ranking zerado
        const nova = bolao.temporadaNovaParaAnunciar();
        if (nova && ch) {
            await ch.send(`🆕 **Bolão ${nova} aberto!** O ranking começou do zero. Os primeiros jogos já aceitam palpite — use **/palpitar** (ou **!bolao** no Zap). Boa sorte! ⚽`)
                .catch(e => console.error('Falha ao anunciar temporada nova:', e.message));
        }
    } catch (erro) {
        console.error('Falha na sincronização:', erro.message);
    } finally {
        sincronizando = false;
    }
}

// Placar ao vivo: gera avisos de gol/fim e manda no privado de quem torce para os times do jogo.
let aoVivoRodando = false;
async function cicloAoVivo() {
    if (aoVivoRodando) return;
    aoVivoRodando = true;
    try {
        await aovivo.checarAoVivo();
        for (const ev of aovivo.eventosPendentesDiscord()) {
            if (!aovivo.marcarDiscord(ev.id)) continue;
            for (const t of aovivo.torcedores(ev.times)) {
                const user = await client.users.fetch(t.discord_id).catch(() => null);
                await user?.send(ev.texto.replace(/\*/g, '**')).catch(() => {});
            }
        }
    } catch (e) {
        console.error('Falha no placar ao vivo:', e.message);
    } finally {
        aoVivoRodando = false;
    }
}

// Alertas vão no privado de ADMIN_DISCORD_ID ou, se não tiver, do dono do servidor.
async function avisarAdmin(texto) {
    const id = process.env.ADMIN_DISCORD_ID || (config.guildId && (await client.guilds.fetch(config.guildId).catch(() => null))?.ownerId);
    const user = id && await client.users.fetch(id).catch(() => null);
    if (user) await user.send(texto);
    else console.warn('Monitor sem destinatário:', texto);
}

client.once(Events.ClientReady, async c => {
    console.log(`⚽ Bolão online como ${c.user.tag}`);
    try {
        await registrarComandos();
    } catch (e) {
        console.error('Bolão desligado:', e.message);
        await client.destroy();
        return;
    }
    await ciclo();
    setInterval(ciclo, config.syncMinutos * 60_000);
    setInterval(cicloAoVivo, 30_000);
    // Monitor: visita os outros bots a cada 5 min (mantém acordados) e avisa o admin se algum cair.
    const monitorar = () => rodarMonitor(avisarAdmin, { ok: client.isReady(), detalhe: client.user?.tag ?? 'desconectado' })
        .catch(e => console.error('Monitor:', e.message));
    monitorar();
    setInterval(monitorar, 5 * 60_000);
    // Backup diário dos bancos (por volta das 4h; checa de hora em hora)
    verificarBackup(avisarAdmin);
    setInterval(() => verificarBackup(avisarAdmin), 60 * 60_000);
});

// Servidor HTTP mínimo: a hospedagem precisa de uma porta respondendo.
http.createServer((req, res) => {
    // Página de status pública (bolao.mrbnexus.com.br/status) e os mesmos dados em JSON
    const caminho = req.url.split('?')[0].replace(/\/$/, '');
    if (caminho === '/status' || caminho === '/status.json') {
        try {
            const json = caminho.endsWith('.json');
            res.writeHead(200, { 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' });
            return res.end(json ? JSON.stringify(dadosStatus()) : paginaStatus());
        } catch (e) {
            console.error('Página de status:', e.message);
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Erro ao montar a página de status.');
        }
    }
    const ok = client.isReady();
    res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok, bot: client.user?.tag ?? null, rodada: ok ? bolao.rodadaAtual() : null }));
}).listen(Number(process.env.PORT || 3000), () => console.log(`Health check na porta ${process.env.PORT || 3000}`));

client.login(config.token).catch(e => console.error('Falha no login do Discord:', e.message));
