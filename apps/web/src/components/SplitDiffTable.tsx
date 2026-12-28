/**
 * Osmat — Side-by-Side Split Diff Table Renderer (`SplitDiffTable.tsx`).
 * Renders paired old/new diff rows inside `ScrollableCodeRegion`, preserving full-width
 * hunk/meta headers, `tabular-nums` line gutters, and anchored inline line-comment triggers.
 * Author: Tanner
 */
import { Fragment, memo } from 'react';
import type {
  DiffLineCommentTarget,
  SplitDiffCell,
  SplitDiffRow,
} from '../lib/diffSplitLayout';
import { DiffLineCommentPopover } from './DiffLineCommentPopover';
import { IconPlus } from './Icons';

export interface SplitDiffTableProps {
  rows: ReadonlyArray<SplitDiffRow>;
  filePath?: string;
  isEn: boolean;
  canComment: boolean;
  activeComment: DiffLineCommentTarget | null;
  onOpenComment: (target: DiffLineCommentTarget) => void;
  onSubmitComment: (note: string) => void;
  onCloseComment: () => void;
}

function buildCommentLabel(filePath: string | undefined, lineNumber: number | undefined, isEn: boolean): string {
  const base = filePath?.trim() || (isEn ? 'diff' : '代码差异');
  return lineNumber !== undefined ? `${base}:L${lineNumber}` : base;
}

export function formatDiffCommentButtonLabel(
  side: 'old' | 'new',
  lineNumber: number | undefined,
  isEn: boolean,
): string {
  if (lineNumber !== undefined) {
    return isEn
      ? `Comment on ${side} line L${lineNumber}`
      : `评论${side === 'old' ? '旧版' : '新版'}第 ${lineNumber} 行`;
  }
  return isEn
    ? `Comment on ${side} line`
    : `评论${side === 'old' ? '旧版' : '新版'}此行`;
}

export const SplitDiffTable = memo(function SplitDiffTable({
  rows,
  filePath,
  isEn,
  canComment,
  activeComment,
  onOpenComment,
  onSubmitComment,
  onCloseComment,
}: SplitDiffTableProps) {
  const trimmedPath = filePath?.trim();
  const tableCaption = trimmedPath
    ? (isEn ? `Split diff for ${trimmedPath}` : `${trimmedPath} 双栏代码差异`)
    : (isEn ? 'Split diff' : '双栏代码差异');

  const renderSideCells = (cell: SplitDiffCell | null, side: 'old' | 'new') => {
    if (!cell) {
      return (
        <>
          <td className={`ah-diff-split-ln is-empty is-${side} tabular`} />
          <td className={`ah-diff-split-code is-empty is-${side}`} />
        </>
      );
    }

    const kind = cell.line.kind;
    const isCommentable = canComment && (kind === 'add' || kind === 'del' || kind === 'ctx');
    const isSelected =
      activeComment !== null &&
      activeComment.sourceIndex === cell.sourceIndex &&
      activeComment.side === side;

    return (
      <>
        <td className={`ah-diff-split-ln is-${kind} is-${side} tabular${isSelected ? ' is-comment-active' : ''}`}>
          <span className="ah-diff-split-ln-inner">
            <span className="ah-diff-split-ln-num">{cell.lineNumber ?? ''}</span>
            {isCommentable ? (
              <button
                type="button"
                className={`ah-diff-comment-trigger${isSelected ? ' is-active' : ''}`}
                aria-label={formatDiffCommentButtonLabel(side, cell.lineNumber, isEn)}
                aria-expanded={isSelected}
                onClick={() =>
                  onOpenComment({
                    sourceIndex: cell.sourceIndex,
                    side,
                    lineKind: kind,
                    lineNumber: cell.lineNumber,
                    lineText: cell.line.text,
                  })
                }
              >
                <IconPlus size={10} />
              </button>
            ) : null}
          </span>
        </td>
        <td className={`ah-diff-split-code is-${kind} is-${side}${isSelected ? ' is-comment-active' : ''}`}>
          <span className="ah-diff-code">{cell.line.text || ' '}</span>
        </td>
      </>
    );
  };

  return (
    <table className="ah-diff-split-table">
      <caption className="visually-hidden">{tableCaption}</caption>
      <colgroup>
        <col className="ah-diff-split-col-ln" />
        <col className="ah-diff-split-col-code" />
        <col className="ah-diff-split-col-ln" />
        <col className="ah-diff-split-col-code" />
      </colgroup>
      <thead className="visually-hidden">
        <tr>
          <th scope="col">{isEn ? 'Old line' : '旧行号'}</th>
          <th scope="col">{isEn ? 'Old code' : '旧代码'}</th>
          <th scope="col">{isEn ? 'New line' : '新行号'}</th>
          <th scope="col">{isEn ? 'New code' : '新代码'}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, idx) => {
          if (row.kind === 'hunk' || row.kind === 'meta') {
            return (
              <tr key={`${row.kind}-${row.sourceIndex}`} className={`ah-diff-split-full is-${row.kind}`}>
                <td colSpan={4} className={`ah-diff-split-full-cell is-${row.kind}`}>
                  <span className="ah-diff-code">{row.text || ' '}</span>
                </td>
              </tr>
            );
          }

          const matchesLeft =
            activeComment !== null &&
            row.left !== null &&
            activeComment.sourceIndex === row.left.sourceIndex &&
            activeComment.side === 'old';
          const matchesRight =
            activeComment !== null &&
            row.right !== null &&
            activeComment.sourceIndex === row.right.sourceIndex &&
            activeComment.side === 'new';
          const showPopoverHere = matchesLeft || matchesRight;

          return (
            <Fragment key={`pair-${idx}-${row.left?.sourceIndex ?? 'n'}-${row.right?.sourceIndex ?? 'n'}`}>
              <tr className="ah-diff-split-row">
                {renderSideCells(row.left, 'old')}
                {renderSideCells(row.right, 'new')}
              </tr>
              {showPopoverHere && activeComment ? (
                <tr className="ah-diff-split-popover-row">
                  <td colSpan={4} className="ah-diff-split-popover-cell">
                    <DiffLineCommentPopover
                      targetLabel={buildCommentLabel(filePath, activeComment.lineNumber, isEn)}
                      lineText={activeComment.lineText}
                      isEn={isEn}
                      onSubmit={onSubmitComment}
                      onClose={onCloseComment}
                    />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
});
