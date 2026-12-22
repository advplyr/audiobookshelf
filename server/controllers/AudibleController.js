const Logger = require('../Logger')

/**
 * Current-user Audible linking and sync.
 * Responses never include tokens, the device private key, or the PKCE verifier.
 */
class AudibleController {
  constructor() {}

  /**
   * GET /api/me/audible
   * @param {import('./MeController').RequestWithUser} req
   * @param {import('express').Response} res
   */
  async getStatus(req, res) {
    try {
      res.json(await this.audibleSyncManager.status(req.user))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }

  /**
   * POST /api/me/audible/connect
   * Body: { marketplace }
   */
  async connect(req, res) {
    try {
      const marketplace = req.body?.marketplace
      if (!marketplace || typeof marketplace !== 'string') {
        return res.status(400).send('Unsupported Audible marketplace')
      }
      res.json(await this.audibleSyncManager.connect(req.user, marketplace))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }

  /**
   * POST /api/me/audible/complete
   * Body: { redirectUrl }
   */
  async complete(req, res) {
    try {
      const redirectUrl = req.body?.redirectUrl
      if (!redirectUrl || typeof redirectUrl !== 'string') {
        return res.status(400).send('Redirect URL is missing the Amazon authorization code')
      }
      res.json(await this.audibleSyncManager.complete(req.user, redirectUrl))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }

  /**
   * PATCH /api/me/audible
   * Body: { enabled?, intervalMinutes?, pullTimeoutSeconds? }
   */
  async update(req, res) {
    try {
      res.json(await this.audibleSyncManager.updateSettings(req.user, req.body || {}))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }

  /**
   * POST /api/me/audible/sync
   */
  async syncNow(req, res) {
    try {
      res.json(await this.audibleSyncManager.syncNow(req.user))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }

  /**
   * DELETE /api/me/audible
   */
  async disconnect(req, res) {
    try {
      res.json(await this.audibleSyncManager.disconnect(req.user))
    } catch (error) {
      sendAudibleError(res, error)
    }
  }
}

function sendAudibleError(res, error) {
  const status = error.statusCode || 500
  if (status >= 500) Logger.error(`[AudibleController] ${error.message}`)
  res.status(status).send(error.message || 'Audible request failed')
}

module.exports = new AudibleController()
