import { useEffect, useState } from 'react'
import { IconCheck, IconCopy } from '@tabler/icons-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * A shell command in mono with a copy button that confirms in place. `multiline` keeps the line
 * breaks, for a config snippet.
 */
export function CopyCommand({
  command,
  multiline = false,
}: {
  command: string
  multiline?: boolean
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1_600)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <span
      className={cn(
        'flex max-w-full gap-1 rounded-md border border-border bg-card py-0.5 pr-0.5 pl-2.5',
        multiline ? 'items-start py-1.5' : 'items-center',
      )}
    >
      <code
        className={cn(
          'min-w-0 overflow-x-auto font-mono text-xs text-foreground',
          multiline ? 'whitespace-pre' : 'whitespace-nowrap',
        )}
      >
        {command}
      </code>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copied ? 'Copied' : multiline ? 'Copy snippet' : `Copy ${command}`}
        onClick={() => {
          void navigator.clipboard
            ?.writeText(command)
            .then(() => setCopied(true))
            .catch(() => undefined)
        }}
      >
        {copied ? <IconCheck aria-hidden="true" /> : <IconCopy aria-hidden="true" />}
      </Button>
    </span>
  )
}
