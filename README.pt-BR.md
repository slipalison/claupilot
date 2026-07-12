# claupilot

> Use a customização do **GitHub Copilot** do seu repositório a partir do **Claude Code** — sem commitar um único arquivo específico do Claude.

[![CI](https://github.com/slipalison/claupilot/actions/workflows/ci.yml/badge.svg)](https://github.com/slipalison/claupilot/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40slipalison%2Fclaupilot)](https://www.npmjs.com/package/@slipalison/claupilot)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

*Read this in [English](README.md).*

## O problema

Seu time (ou empresa) padroniza o **GitHub Copilot** e o layout de customização `.github/` —
`copilot-instructions.md`, instruction files, prompt files, agents customizados, skills. Você prefere
desenvolver com o **Claude Code**, mas há duas restrições:

1. O Claude Code não lê nenhum arquivo de customização do Copilot.
2. Você não pode commitar nada específico do Claude (`CLAUDE.md`, `.claude/`, …) no repositório —
   e duplicar o conteúdo na mão apodrece imediatamente.

O **claupilot** resolve os dois. Ele faz a ponte da estrutura do Copilot para o Claude Code
*localmente*, no início da sessão, e mantém tudo que cria invisível para o git.

## O que é bridgeado

| Copilot (commitado, fonte de verdade) | Claude Code (local, nunca commitado) | Como |
|---|---|---|
| `.github/copilot-instructions.md` | Contexto da sessão | Injetado por hook SessionStart, como se fosse `CLAUDE.md` |
| `AGENTS.md` | Contexto da sessão | Injetado (o Copilot CLI lê os dois — o claupilot também) |
| `.github/instructions/*.instructions.md` | `.claude/rules/*.md` (rules com escopo por path) | Gerado — globs `applyTo` viram `paths:`, carregadas sob demanda pelo Claude Code |
| `.github/prompts/*.prompt.md` | `.claude/commands/*.md` → `/nome` | Gerado com tradução de frontmatter e variáveis |
| `.github/agents/*.md`, `*.agent.md` | `.claude/agents/*.md` (subagents) | Gerado com mapeamento de tools/modelo |
| `.github/skills/*/SKILL.md`, `.agents/skills/` | `.claude/skills/*` | **Linkado** (junction/symlink) — mesmo padrão aberto [Agent Skills](https://agentskills.io), zero conversão |

Tudo cai em `<repo>/.claude/`, que o claupilot esconde do git via **`.git/info/exclude`** — um
ignore local que nunca é commitado. O `git status` fica limpo, o `.gitignore` nunca é tocado, e
nada relacionado ao Claude consegue vazar num commit ou PR.

## Instalação

Requer [Node.js](https://nodejs.org) ≥ 18 (Claude Code ≥ 2.x).

**Como plugin do Claude Code (recomendado)** — dentro do Claude Code:

```
/plugin marketplace add slipalison/claupilot
/plugin install claupilot@claupilot
```

Reinicie o Claude Code. A partir daí, toda sessão iniciada num repo com customização do Copilot é
bridgeada automaticamente. Sem setup por repositório.

**CLI standalone (sem plugin)**:

```bash
npx @slipalison/claupilot sync          # bridgeia o repo atual
npx @slipalison/claupilot check         # dry-run: mostra o que mudaria
npx @slipalison/claupilot context       # prévia do contexto que seria injetado
npx @slipalison/claupilot clean         # remove tudo que o claupilot criou
```

**Hook no nível do usuário (sem plugin, sync automático)** — em `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "npx --yes @slipalison/claupilot sync --hook",
            "timeout": 60
          }
        ]
      }
    ]
  }
}
```

## Como funciona

```
início da sessão
     │
     ▼
Hook SessionStart ──► node claupilot.mjs sync --hook
     │
     ├─ descobre  .github/{copilot-instructions.md, instructions/, prompts/, agents/, skills/}, AGENTS.md, .agents/skills/
     ├─ traduz    frontmatter, tools, modelos, variáveis ${input:*}
     ├─ sincroniza .claude/{agents,commands,rules,skills}  (gerenciado por marcadores, idempotente)
     ├─ exclui    .git/info/exclude                        (bloco "/.claude/" gerenciado)
     └─ injeta    instruções de repositório como additionalContext
```

- **Instruction files** viram **rules** nativas do Claude Code (`.claude/rules/*.md`): os globs de
  `applyTo` são traduzidos pro frontmatter `paths:`, então o Claude Code carrega cada rule apenas
  quando toca arquivos que casam — exatamente a semântica do `applyTo` no Copilot. `applyTo: "**"`
  (ou ausente) vira rule incondicional; subdiretórios de instructions são espelhados. Arquivos de
  repositório inteiro (`copilot-instructions.md`, `AGENTS.md`) são injetados como contexto da sessão.
- **Skills não precisam de tradução** — Agent Skills é um padrão aberto compartilhado por Copilot e
  Claude. O claupilot linka `.claude/skills/<nome>` → `.github/skills/<nome>` (junction no Windows —
  sem admin — symlink no Linux/macOS, cópia como fallback ou com `--no-links`). Edições na fonte
  refletem ao vivo.
- **Agents e prompts** são arquivos gerados com camada de tradução (abaixo) e um comentário
  marcador identificando-os como gerenciados pelo claupilot.

### Regras de tradução

**Tools** (nomes canônicos do Copilot, aliases documentados, vocabulário do VS Code e MCP):

| Copilot | Claude Code |
|---|---|
| `execute`, `shell`, `bash`, `powershell` | `Bash` (+ `PowerShell`) |
| `read`, `NotebookRead` | `Read` |
| `edit`, `write`, `MultiEdit`, `NotebookEdit`, `editFiles` | `Edit`, `Write` (+ `NotebookEdit`) |
| `search`, `Grep`, `Glob`, `codebase`, `usages` | `Grep`, `Glob` (+ `Read` para `codebase`) |
| `web`, `WebSearch`, `WebFetch`, `fetch` | `WebSearch`, `WebFetch` |
| `agent`, `custom-agent`, `Task` | `Agent` |
| `todo`, `TodoWrite` | `TodoWrite` |
| `server/tool` (MCP) | `mcp__server__tool` |

Se algum token não mapear (ex.: `server/*`), o campo `tools` é **omitido por inteiro** — o subagent
herda todas as tools em vez de perder capacidade silenciosamente. O motivo fica registrado num
comentário `claupilot:notes` dentro do arquivo gerado.

**Modelos**: `claude-sonnet-*` → `sonnet`, `claude-opus-*` → `opus`, `claude-haiku-*` → `haiku`.
GPT/Gemini/outros são descartados (usa-se o modelo da sessão) com nota.

**Variáveis de prompt**: um único `${input:x}` → `$ARGUMENTS`; múltiplos → `$1`, `$2`, … por ordem
de aparição (o `argument-hint` é derivado, ou preservado quando a fonte declara um). `${selection}`
vira referência em linguagem natural. Um `agent:` customizado num prompt file mapeia para o
subagent bridgeado de mesmo nome.

## Garantias

- **Zero pegada no repositório.** Nada que o claupilot escreve é visível pro git. Ele edita apenas
  `.git/info/exclude` (que nunca é commitado) — jamais o `.gitignore`.
- **Nunca toca nos seus arquivos.** Arquivos gerados carregam marcador `claupilot:managed`; qualquer
  coisa sem marcador — seus próprios commands, agents, skills — nunca é modificada nem apagada.
- **Fonte de verdade continua em `.github/`.** Edite as fontes, não os gerados; o próximo início de
  sessão (ou `/claupilot:sync`) re-sincroniza. Fontes apagadas têm seus gerados removidos.
- **Idempotente e rápido.** Fontes inalteradas → zero escritas, poucos milissegundos.
- **Nunca quebra a sessão.** Em modo hook, qualquer erro interno é engolido (logado no stderr) e a
  sessão inicia normalmente.
- **Offline e sem dependências.** Script Node de arquivo único, sem acesso à rede, zero deps de runtime.

## Comandos do plugin

| Comando | O que faz |
|---|---|
| `/claupilot:sync` | Re-sincroniza agora e reporta o que mudou |
| `/claupilot:doctor` | Diagnóstico dry-run: assets descobertos, mudanças pendentes, status do git exclude |

## Bom saber

- **Primeiro sync num repo**: skills/agents/commands/rules materializados durante o início da sessão
  são descobertos pelo Claude Code no *próximo* início (o contexto injetado cobre o intervalo com
  ponteiros MUST-read, e instruções de repositório valem imediatamente). Reinicie ou use `/clear`
  uma vez após o primeiro bridge de um repo.
- **A direção inversa é nativa**: o GitHub Copilot CLI já lê `.claude/skills/`, `CLAUDE.md` e
  `.mcp.json`. O claupilot preenche a direção que falta — Claude Code lendo o layout do Copilot.
- **Servidores MCP**: ambos leem `.mcp.json` na raiz do repo; config MCP não precisa de bridge.
- **Prompt files** não são suportados pelo próprio Copilot CLI (só VS Code) — o claupilot bridgeia
  para o Claude Code mesmo assim.
- **`hooks` do Copilot** (`.github/hooks/*.json`) intencionalmente não são bridgeados: executar
  comandos de hook entre ferramentas tem implicações de segurança. Pode virar opt-in no futuro.
- **Worktrees e monorepos**: git worktrees são suportados (o bloco de exclude vai pro git dir
  comum); `.github/` aninhados em pacotes de monorepo não são varridos (apenas a raiz).
- **Windows**: junctions no lugar de symlinks — funcionam sem Developer Mode e sem admin.

## Comparação com o que já existe

[rulesync](https://github.com/dyoshikawa/rulesync), [ruler](https://github.com/intellectronica/ruler)
e [dotagent](https://github.com/johnlindquist/dotagent) resolvem sync multi-ferramenta sendo donos da
fonte de verdade em diretório próprio e *gerando* os arquivos por ferramenta — que são commitados
(ou exigem editar `.gitignore`). O claupilot tem o formato oposto: **o layout commitado do Copilot
segue sendo a fonte de verdade, e o lado Claude é um cache local descartável e invisível pro git.**
Nada para adotar, nada para commitar, nada para os colegas verem.

## Desenvolvimento

```bash
npm test                 # suíte baseada em fixtures (node puro, sem framework)
npm run test:coverage    # mesma suíte sob c8 (lcov para o SonarQube)
claude plugin validate . # valida manifests de plugin/marketplace
```

O CI roda a matriz de testes em Linux e Windows (Node 18/20/24), valida o manifest do plugin, faz
dry-run de publish no npm e roda SonarQube com quality gate bloqueante. Releases são dirigidas por
tag (`vX.Y.Z`) e publicam no npm com provenance.

## Licença

[MIT](LICENSE)
