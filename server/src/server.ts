import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import * as express from 'express'
import * as compression from 'compression'
import { NextFunction, Request, Response } from 'express'
import * as Sentry from '@sentry/node'
import { StatusCodes } from 'http-status-codes'
import 'source-map-support/register'
import { importLocales } from './lib/model/db/import-locales'
import { importTargetSegments } from './lib/model/db/import-target-segments'
import { scrubUserActivity } from './lib/model/db/scrub-user-activity'
import Model from './lib/model'
import API from './lib/api'
import { redis, useRedis, redlock } from './lib/redis-cache'
import { APIError, getElapsedSeconds } from './lib/utility'
import { getConfig } from './config-helper'
import fetchLegalDocument from './fetch-legal-document'
import { createTaskQueues, TaskQueues } from './lib/takeout'
import getCSPHeaderValue from './csp-header-value'
import { ValidationError } from 'express-json-validator-middleware'
import { setupUpdateValidatedSentencesQueue } from './infrastructure/queues/updateValidatedSentencesQueue'
import { setupBulkSubmissionQueue } from './infrastructure/queues/bulkSubmissionQueue'
import { importSentences } from './lib/model/db/import-sentences'
import { setupAuthRouter } from './auth-router'
import { TimeUnits } from 'common'

const MAINTENANCE_VERSION_KEY = 'maintenance-version'
const FULL_CLIENT_PATH = path.join(__dirname, '..', '..', 'web')
const MAINTENANCE_PATH = path.join(__dirname, '..', '..', 'maintenance')
const { RELEASE_VERSION, ENVIRONMENT, PROD } = getConfig()
const CSP_HEADER_VALUE = getCSPHeaderValue()
const SECONDS_IN_A_YEAR = 365 * 24 * 60 * 60

export default class Server {
  app: express.Application
  server: http.Server
  model: Model
  api: API
  taskQueues: TaskQueues
  isLeader: boolean

  get version() {
    const { ENVIRONMENT, RELEASE_VERSION } = getConfig()
    return ENVIRONMENT + RELEASE_VERSION
  }

  constructor(options?: {
    bundleCrossLocaleMessages: boolean
    setupQueues: boolean
  }) {
    options = { bundleCrossLocaleMessages: true, setupQueues: true, ...options }
    this.model = new Model()
    this.api = new API(this.model)

    useRedis.then(ready => {
      if (ready && options.setupQueues) {
        this.taskQueues = createTaskQueues(this.api.takeout)
        this.api.takeout.setQueue(this.taskQueues.dataTakeout)
        setupUpdateValidatedSentencesQueue()
        setupBulkSubmissionQueue()
      }
    })

    this.isLeader = null
    this.app = express()
  }

  setupApp = async () => {
    const app = this.app
    const staticOptions = {
      setHeaders: (response: express.Response) => {
        // Basic Information
        response.set('X-Release-Version', RELEASE_VERSION)
        response.set('X-Environment', ENVIRONMENT)

        // security-centric headers
        response.removeHeader('x-powered-by')
        response.set('X-Production', PROD ? 'On' : 'Off')
        response.set('Content-Security-Policy', CSP_HEADER_VALUE)
        response.set('X-Content-Type-Options', 'nosniff')
        response.set('X-XSS-Protection', '1; mode=block')
        response.set('X-Frame-Options', 'DENY')
        response.set(
          'Strict-Transport-Security',
          'max-age=' + SECONDS_IN_A_YEAR
        )
      },
    }
    // 'true' = trust left-most X-Forwarded-For. TODO: set precise value once proxy chain confirmed.
    app.set('trust proxy', true)
    app.use(express.json())

    app.use(compression())
    if (PROD) {
      app.use(this.ensureSSL)
    }

    if (getConfig().MAINTENANCE_MODE + '' === 'true') {
      this.print('Application starting in maintenance mode')

      app.use(express.static(MAINTENANCE_PATH, staticOptions))

      app.use(/(.*)/, (_request, response) => {
        response.sendFile('index.html', { root: MAINTENANCE_PATH })
      })
    } else {
      app.use((request, response, next) => {
        // redirect to omit trailing slashes
        if (request.path.substr(-1) == '/' && request.path.length > 1) {
          const query = request.url.slice(request.path.length)
          const host = request.get('host')
          response.redirect(
            StatusCodes.MOVED_PERMANENTLY,
            `https://${host}${request.path.slice(0, -1)}${query}`
          )
        } else {
          next()
        }
      })

      app.get('/robots.txt', function (req, res) {
        res.type('text/plain')
        res.send('User-agent: *\nDisallow: /spontaneous-speech/')
      })

      app.use(await setupAuthRouter())

      app.use('/api/v1', this.api.getRouter())

      app.use(express.static(FULL_CLIENT_PATH, staticOptions))

      this.setupCrossLocaleRoute()

      this.setupPrivacyAndTermsRoutes()

      app.use(
        /(.*)/,
        express.static(FULL_CLIENT_PATH + '/index.html', staticOptions)
      )

      // Handle validation errors before Sentry so they don't appear as unhandled errors
      app.use(
        (
          error: any,
          request: Request,
          response: Response,
          next: NextFunction
        ) => {
          if (error instanceof ValidationError) {
            console.warn(
              '[validation] Request validation failed:',
              request.method,
              request.originalUrl,
              JSON.stringify(error.validationErrors)
            )
            const errors: string[] = PROD
              ? ['invalid request']
              : (
                  Object.values(
                    error.validationErrors as Record<string, { message?: string }[]>
                  ) as { message?: string }[][]
                )
                  .flat()
                  .map(e => e.message ?? 'invalid value')
            return response
              .status(StatusCodes.BAD_REQUEST)
              .json({ errors })
          }
          next(error)
        }
      )

      // Enable Sentry error handling
      Sentry.setupExpressErrorHandler(app)
      app.use(
        (
          error: any,
          request: Request,
          response: Response,
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          _next: NextFunction // this unused parameter must be included for error handling middleware
        ) => {
          console.error(error)

          const isAPIError = error instanceof APIError
          return response
            .status(error?.status || StatusCodes.INTERNAL_SERVER_ERROR)
            .json({
              message: isAPIError ? error.message : 'Something went wrong',
            })
        }
      )
    }
  }

  private ensureSSL(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    // Set by HTTPS load-balancers like ELBs
    if (req.headers['x-forwarded-proto'] === 'http') {
      // Send to https please, always and forever
      res.redirect(
        StatusCodes.PERMANENT_REDIRECT,
        'https://' + req.headers.host + req.url
      )
    } else {
      return next()
    }
  }

  private setupCrossLocaleRoute() {
    const localesPath = path.join(FULL_CLIENT_PATH, 'locales')
    const crossLocaleMessages = fs
      .readdirSync(localesPath)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .reduce((obj: any, locale: string) => {
        const filePath = path.join(localesPath, locale, 'cross-locale.ftl')
        if (fs.existsSync(filePath)) {
          obj[locale] = fs.readFileSync(filePath, 'utf-8')
        }
        return obj
      }, {})

    this.app.get('/cross-locale-messages.json', (request, response) => {
      response.json(crossLocaleMessages)
    })
  }

  private setupPrivacyAndTermsRoutes() {
    this.app.get(
      '/privacy/:locale.html',
      async ({ params: { locale } }, response) => {
        response.send(await fetchLegalDocument('privacy_notice', locale))
      }
    )
    this.app.get(
      '/terms/:locale.html',
      async ({ params: { locale } }, response) => {
        response.send(await fetchLegalDocument('terms', locale))
      }
    )
    this.app.get(
      '/challenge-terms/:locale.html',
      async (_request, response) => {
        response.send(await fetchLegalDocument('challenge_terms', 'en'))
      }
    )
  }

  /**
   * Log application level messages in a common format.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private print(...args: any[]) {
    args.unshift('APPLICATION --')
    // eslint-disable-next-line prefer-spread
    console.log.apply(console, args)
  }

  /**
   * Perform any scheduled maintenance on the data model. A step that fails
   * throws, and the steps after it do not run.
   */
  async performMaintenance(): Promise<void> {
    const start = Date.now()
    this.print('[maintenance] Performing Maintenance')

    try {
      await this.model.performMaintenance()
      await scrubUserActivity()
      await importLocales()

      // We no longer need to import sentences from files since users can now
      // directly add sentences on the CV platform. However, it is still
      // valuable to set up a local development environment.
      if ('local' == getConfig().ENVIRONMENT && getConfig().IMPORT_SENTENCES) {
        const import_languages = getConfig().IMPORT_LANGUAGES
        await importSentences(
          await this.model.db.mysql.createPool(),
          import_languages ? import_languages.trim().split(',') : []
        )
      }

      await importTargetSegments()
      this.print('[maintenance] Maintenance complete')
    } finally {
      this.print(
        `[maintenance] ${getElapsedSeconds(start)}s to perform maintenance`
      )
    }
  }

  /**
   * Kill the http server if it's running.
   */
  kill(): void {
    if (this.server) {
      this.server.close()
      this.server = null
    }
    this.model.cleanUp()
  }

  /**
   * Boot up the http server.
   */
  listen(): void {
    // Begin handling requests before clip list is loaded.
    const port = getConfig().SERVER_PORT
    this.server = this.app.listen(port, () =>
      this.print(`listening at http://localhost:${port}`)
    )
  }

  /**
   * Make sure we have a connection to the database.
   */
  async ensureDatabase(): Promise<void> {
    try {
      await this.model.ensureDatabaseSetup()
    } catch (err) {
      console.error('could not connect to db', err)
    }
  }

  async hasMigrated(): Promise<boolean> {
    this.print('checking migration status')
    const result = await redis.get(MAINTENANCE_VERSION_KEY)
    const hasMigrated = result == this.version
    if (hasMigrated) {
      this.print('[maintenance] Already performed')
    }
    return hasMigrated
  }

  /**
   * Start up everything.
   */
  async run(options?: { doImport: boolean }): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    options = { doImport: true, ...options }
    this.print('starting')

    await this.ensureDatabase()

    this.listen()
    const { ENVIRONMENT } = getConfig()

    if (!ENVIRONMENT || ENVIRONMENT === 'local') {
      await this.performMaintenance().catch(e =>
        this.print('[maintenance] Error during maintenance', e)
      )
      return
    }

    if (await this.hasMigrated()) {
      return
    }

    // Try to acquire the lock - if another pod has it, this pod serves without
    // running maintenance
    this.print('acquiring lock')
    let lock
    try {
      lock = await redlock.lock(
        'common-voice-maintenance-lock',
        6 * TimeUnits.HOUR /* keep lock for 6 hours */
      )
      console.log('lock acquired: ', lock?.resource?.toString())
    } catch (lockError) {
      // Another pod is performing maintenance
      this.print('[maintenance] Lock held by another pod, checking if complete')

      // Check if maintenance already completed
      if (await this.hasMigrated()) {
        this.print('[maintenance] Already completed by another pod')
        return
      }

      // Maintenance not done yet: this pod serves without running it, and the
      // next pod that starts once the lock is free runs it if it is still not
      // done.
      throw new Error(
        '[maintenance] Another pod is on it - this pod serves without running it'
      )
    }

    // We have the lock - perform maintenance. The version is marked done only
    // when it succeeds, so a failed one runs again at the next pod start.
    try {
      await this.performMaintenance()
      await redis.set(MAINTENANCE_VERSION_KEY, this.version)
    } catch (e) {
      this.print('[maintenance] Error during maintenance', e)
    } finally {
      // Release lock (will auto-expire after 6h if this fails)
      await lock.unlock().catch(() => {})
    }
  }

  /**
   * Reset the database to initial factory settings.
   */
  async resetDatabase(): Promise<void> {
    await this.model.db.drop()
    await this.model.ensureDatabaseSetup()
  }

  async emptyDatabase() {
    await this.model.db.empty()
  }
}
