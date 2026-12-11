import React from 'react';
import { Code2, FolderGit2, Trash2 } from 'lucide-react';

export default function ProjectsPage({ projects, onOpenProject, onDeleteProject }) {
  return (
    <div className="page-scroll">
      <div className="page-container">
        <div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Saved Projects</h2>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Multi-file workspaces saved locally in SQLite. Open any project to resume editing and
            AI analysis.
          </p>
        </div>

        {projects.length === 0 ? (
          <div className="card" style={{ textAlign: 'center', padding: 36 }}>
            <FolderGit2 size={32} color="var(--text-muted)" style={{ marginBottom: 10 }} />
            <div style={{ fontWeight: 600, marginBottom: 4 }}>No saved projects yet</div>
            <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              Open the Coding Workspace, upload or write your files, and click &ldquo;Save
              Project&rdquo;.
            </div>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 12 }}>
            {projects.map((proj) => (
              <div
                key={proj.id}
                className="card"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 14,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 3 }}>{proj.name}</div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    {proj.description || `${proj.files?.length || 0} file(s)`}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => onOpenProject(proj)}
                  >
                    <Code2 size={14} />
                    <span>Open in Workspace</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-danger-ghost"
                    onClick={() => onDeleteProject(proj.id)}
                    title="Delete project"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
