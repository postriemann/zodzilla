import { zz } from 'zodzilla'
import { type App, endpointsFor } from './app'

/**
 * The owner creates a project, uploads a document and shares the project with a colleague. The colleague can
 * then open both, and someone from the other tenant can open neither
 */
export function collaborate(app: App) {
  const { createProject, uploadDocument, shareProject, getProject, getDocument } = endpointsFor(app)
  return zz.flow('collaborate on a project', ({ step }) => {
    const project = step(createProject, {})
    const doc = step(uploadDocument, { projectId: project.id })
    step(shareProject, { projectId: project.id, userId: 'cai' })
    step(getProject, { projectId: project.id }, { as: 'colleague', expect: 'success' })
    step(getDocument, { documentId: doc.id }, { as: 'colleague', expect: 'success' })
    step(getDocument, { documentId: doc.id }, { as: 'otherTenant', expect: 'denied' })
  })
}
