import { useState } from 'react'
import type { McpSettingsDto } from '@hinomi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  IconAlertTriangle,
  IconCheck,
  IconExternalLink,
  IconKey,
  IconLoader2,
  IconPower,
  IconRefresh,
  IconTerminal2,
  IconTrash,
} from '@tabler/icons-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyCommand } from '@/components/copy-command'
import { ErrorState } from '@/components/states/error-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { describeError } from '@/lib/errors'
import { formatRelative } from '@/lib/format'
import {
  connectCommands,
  generateMcpToken,
  mcpSettingsKey,
  mcpSettingsQuery,
  revokeMcpToken,
  updateMcpSettings,
} from '@/lib/mcp-api'
import { SecretReveal } from './secret-reveal'
import { Mono, Panel, SetBox, SetRow, SubHeading } from './settings-section'

export const MCP_DOCS_URL = 'https://github.com/Shironex/hinomi/blob/main/docs/mcp.md'

/** The MCP endpoint for coding agents: the switch, the token and how to connect an agent. */
export function AgentsSection() {
  const mcp = useQuery(mcpSettingsQuery)
  if (mcp.isPending) {
    return (
      <Panel aria-hidden="true">
        <Skeleton className="h-3.5 w-40" />
        <Skeleton className="h-3 w-64" />
      </Panel>
    )
  }
  if (mcp.isError) {
    return (
      <ErrorState
        title="Agent settings did not load"
        error={mcp.error}
        onRetry={() => void mcp.refetch()}
      />
    )
  }
  return <AgentsPanels settings={mcp.data} />
}

function AgentsPanels({ settings }: { settings: McpSettingsDto }) {
  const queryClient = useQueryClient()
  const [token, setToken] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<'rotate' | 'revoke' | null>(null)

  const save = (data: McpSettingsDto) => queryClient.setQueryData(mcpSettingsKey, data)
  const toggle = useMutation({ mutationFn: updateMcpSettings, onSuccess: save })
  const generate = useMutation({
    mutationFn: generateMcpToken,
    // Dropped from the mutation cache as soon as it is reset, so the token is not kept around.
    gcTime: 0,
    onSuccess: (data) => {
      setConfirming(null)
      setToken(data.token)
      save(data.settings)
    },
  })
  const revoke = useMutation({
    mutationFn: revokeMcpToken,
    onSuccess: (data) => {
      setConfirming(null)
      setToken(null)
      save(data)
    },
  })

  const { enabled, tokenSet } = settings
  const shownEnabled = toggle.isPending ? (toggle.variables?.enabled ?? enabled) : enabled
  const endpoint = `${window.location.origin}${settings.path}`
  const commands = connectCommands(endpoint)

  const enableSub = !tokenSet
    ? 'Generate a token first. Every request has to carry it.'
    : enabled
      ? 'Agents with the token can read findings, repos and fix plans. Nothing can be changed.'
      : `While off, ${settings.path} answers 404 like any unknown route`

  return (
    <>
      <SetBox>
        <SetRow
          icon={<IconTerminal2 stroke={1.75} />}
          title="Status"
          sub={<UseLine settings={settings} />}
          aside={
            enabled ? (
              <Badge variant="success">
                <IconCheck aria-hidden="true" />
                On
              </Badge>
            ) : (
              <Badge>
                <IconPower aria-hidden="true" />
                Off
              </Badge>
            )
          }
        >
          {settings.failedAttempts > 0 && settings.lastFailureAt ? (
            <p className="flex items-start gap-2 text-sm text-sev-high">
              <IconAlertTriangle
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0"
                stroke={1.75}
              />
              <span className="min-w-0 break-words">
                {settings.failedAttempts === 1
                  ? '1 request was refused'
                  : `${settings.failedAttempts} requests were refused`}{' '}
                since the server started, the last {formatRelative(settings.lastFailureAt)}. The
                server log says why.
              </span>
            </p>
          ) : null}
        </SetRow>

        <SetRow
          icon={<IconKey stroke={1.75} />}
          title="Token"
          sub={
            tokenSet && settings.tokenCreatedAt
              ? `Made ${formatRelative(settings.tokenCreatedAt)}. Only a hash is stored, so it cannot be shown again.`
              : 'No token yet'
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={generate.isPending}
              onClick={() => {
                generate.reset()
                if (tokenSet) setConfirming('rotate')
                else generate.mutate()
              }}
            >
              {generate.isPending && confirming === null ? (
                <IconLoader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <IconRefresh aria-hidden="true" />
              )}
              {tokenSet ? 'Rotate token' : 'Generate token'}
            </Button>
            {tokenSet ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  revoke.reset()
                  setConfirming('revoke')
                }}
              >
                <IconTrash aria-hidden="true" />
                Revoke
              </Button>
            ) : null}
          </div>
          {generate.error && confirming === null ? (
            <p role="alert" className="text-sm text-sev-critical">
              {describeError(generate.error)}
            </p>
          ) : null}
          {token ? (
            <SecretReveal
              secret={token}
              testId="mcp-token"
              stored="Hinomi keeps only a hash of it and cannot show it again."
              where="the HINOMI_MCP_TOKEN environment variable, as shown below"
              onDone={() => {
                setToken(null)
                // The answer that held the token stays in the mutation until it is cleared.
                generate.reset()
              }}
            />
          ) : null}
        </SetRow>

        <SetRow
          icon={<IconPower stroke={1.75} />}
          title="Serve the MCP endpoint"
          sub={enableSub}
          aside={
            <Switch
              aria-label="Serve the MCP endpoint"
              checked={shownEnabled}
              disabled={(!tokenSet && !enabled) || toggle.isPending}
              onCheckedChange={(next) => toggle.mutate({ enabled: next })}
            />
          }
        />
      </SetBox>
      {toggle.error ? (
        <p role="alert" className="text-sm text-sev-critical">
          {describeError(toggle.error)}
        </p>
      ) : null}

      <SubHeading title="Connect an agent" note="Read only: four tools over findings and repos" />
      <Panel>
        <dl className="grid gap-x-4 gap-y-3 text-sm tab:grid-cols-[140px_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Endpoint</dt>
          <dd className="flex min-w-0 flex-col gap-1.5">
            <CopyCommand command={endpoint} />
            <span className="text-xs text-muted-foreground">
              Streamable HTTP. Agents reach it the way your browser reaches this page, so it stays
              behind the same Tailscale or proxy protection. Never expose it alone.
            </span>
          </dd>
          <dt className="text-muted-foreground">Token</dt>
          <dd className="flex min-w-0 flex-col gap-1.5">
            <CopyCommand command={commands.env} />
            <span className="text-xs text-muted-foreground">
              Paste the token at the silent prompt, so it stays out of your shell history. Keep it
              in your shell profile or a secret store to have it in every session.
            </span>
          </dd>
          <dt className="text-muted-foreground">Claude Code</dt>
          <dd className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              Add this to <Mono>.mcp.json</Mono> in your project:
            </span>
            <CopyCommand command={commands.claudeConfig} multiline />
          </dd>
          <dt className="text-muted-foreground">Codex</dt>
          <dd className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              Add this to <Mono>~/.codex/config.toml</Mono>:
            </span>
            <CopyCommand command={commands.codexConfig} multiline />
          </dd>
          <dt className="text-muted-foreground">Tools</dt>
          <dd className="flex flex-wrap gap-1.5">
            {['overview', 'list_repos', 'repo_findings', 'finding'].map((tool) => (
              <Badge key={tool} variant="outline" className="font-mono">
                {tool}
              </Badge>
            ))}
          </dd>
        </dl>
        <a
          href={MCP_DOCS_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1 self-start text-sm text-accent-ink underline-offset-2 hover:underline"
        >
          MCP guide on GitHub
          <IconExternalLink aria-hidden="true" className="size-3.5" stroke={1.75} />
        </a>
      </Panel>

      <ConfirmDialog
        open={confirming === 'rotate'}
        onOpenChange={(open) => {
          setConfirming(open ? 'rotate' : null)
          if (!open) generate.reset()
        }}
        title="Rotate the MCP token?"
        confirmLabel="Rotate token"
        onConfirm={() => generate.mutate()}
        pending={generate.isPending}
        error={generate.error ? describeError(generate.error) : null}
      >
        The old token stops working at once. Agents using it are refused until you give them the new
        one.
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'revoke'}
        onOpenChange={(open) => {
          setConfirming(open ? 'revoke' : null)
          if (!open) revoke.reset()
        }}
        title="Revoke the MCP token?"
        confirmLabel="Revoke token"
        onConfirm={() => revoke.mutate()}
        pending={revoke.isPending}
        error={revoke.error ? describeError(revoke.error) : null}
      >
        Every agent is refused until you generate a new token.
      </ConfirmDialog>
    </>
  )
}

/** "Last used 5 minutes ago", or why there is none. */
function UseLine({ settings }: { settings: McpSettingsDto }) {
  if (settings.lastUsedAt) return <>Last used by an agent {formatRelative(settings.lastUsedAt)}</>
  if (!settings.tokenSet) return settings.enabled ? 'On, but no token is set' : 'Off, no token yet'
  return settings.enabled ? 'On, no agent has connected yet' : 'Off'
}
