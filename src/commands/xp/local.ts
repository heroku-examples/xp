import {Command, flags as flagTypes} from '@heroku-cli/command'
import * as crypto from 'crypto'
import * as os from 'os'
import {cli} from 'cli-ux'
import {ExperimentEntry, findExperimentByBranch} from '../../types/experiment'
import {readExperimentsConfig, writeExperimentsConfig} from '../../utils/experiments-config'
import {getApp, sanitizeErrorMessage} from '../../utils/heroku-api'
import {buildRule, formatRoute, randomRouteID, validateRoutingFlags} from '../../utils/routing'
import {runTunnel, TUNNEL_TARGET_URL} from '../../utils/tunnel'

const TUNNEL_SECRET_VAR = 'DYNO_PROXY_TUNNEL_SECRET'

export default class Local extends Command {
  static description = 'Route matching staging traffic to an app running on this machine'

  static examples = [
    `$ heroku xp:local --app my-app-staging --port 3000`,
    `$ heroku xp:local -a my-app-staging --port 3000 --header x-xp=me --traffic live`,
    `$ heroku xp:local -a my-app-staging --port 3000 --path /api/v2 --weight 20 --traffic live`,
  ]

  static flags: any = {
    app: flagTypes.app({required: true}),
    remote: flagTypes.remote(),
    port: flagTypes.integer({
      description: 'Port your local app is listening on',
      required: true,
      min: 1,
      max: 65535,
    }),
    weight: flagTypes.integer({char: 'w', description: 'Traffic weight percentage (0-100)'}),
    path: flagTypes.string({char: 'p', description: 'Path-based routing'}),
    query: flagTypes.string({char: 'q', description: 'Query parameter routing (format: key=value)'}),
    header: flagTypes.string({char: 'H', description: 'Header-based routing (format: key=value)'}),
    methods: flagTypes.string({char: 'm', description: 'HTTP methods to route, comma-separated (e.g. GET,POST)'}),
    traffic: flagTypes.string({
      char: 't',
      description: 'mirror (staging still responds) or live (your local app responds)',
      options: ['mirror', 'live'],
    }),
  }

  async run() {
    const {flags} = await this.parse(Local)
    const parentApp = flags.app!
    const branch = `local-${os.userInfo().username}`.replace(/[^a-zA-Z0-9-_.]/g, '-')
    const abort = new AbortController()
    let registered = false

    try {
      validateRoutingFlags(branch, flags)

      // Same defaults and confirmation as xp:create when no routing is given.
      let routing: any = flags
      const hasRouting = flags.weight !== undefined || flags.path || flags.query || flags.header || flags.methods
      if (!hasRouting) {
        this.log('')
        this.log('Default experiment rules:')
        this.log('  methods: GET')
        this.log('  weight: 10')
        this.log(`  traffic: ${flags.traffic ?? 'mirror'}`)
        this.log('')

        const confirmed = await cli.confirm('Route to your local app with these defaults? (y/n)')
        if (!confirmed) {
          this.log('Cancelled. Choose how traffic is routed with flags, for example:')
          this.log('')
          this.log(`  heroku xp:local -a ${parentApp} --port ${flags.port} --header x-xp=me --traffic live`)
          this.log(`  heroku xp:local -a ${parentApp} --port ${flags.port} --weight 25 --traffic live`)
          this.log(`  heroku xp:local -a ${parentApp} --port ${flags.port} --path /api/v2 --methods GET,POST`)
          this.log('')
          this.log('See all options: heroku xp:local --help')
          return
        }

        routing = {...flags, weight: 10, traffic: flags.traffic ?? 'mirror', methods: 'GET'}
      }

      cli.action.start('Registering local experiment')
      const app = await getApp(this.heroku, parentApp)
      const {body: configVars} = await this.heroku.get<Record<string, string>>(`/apps/${parentApp}/config-vars`)
      const secret = configVars[TUNNEL_SECRET_VAR] || crypto.randomBytes(24).toString('hex')

      const experimentsConfig = await readExperimentsConfig(this.heroku, parentApp)
      const existing = findExperimentByBranch(experimentsConfig, branch)
      const entry: ExperimentEntry = {
        appID: '',
        routeID: existing?.routeID ?? randomRouteID(),
        branch,
        url: TUNNEL_TARGET_URL,
        rules: [buildRule(routing)],
      }
      if (existing) {
        experimentsConfig.experiments[experimentsConfig.experiments.indexOf(existing)] = entry
      } else {
        experimentsConfig.experiments.push(entry)
      }

      // One update, so the app restarts once, with the route and the secret.
      await writeExperimentsConfig(this.heroku, parentApp, experimentsConfig, configVars[TUNNEL_SECRET_VAR] ? {} : {[TUNNEL_SECRET_VAR]: secret})
      registered = true
      cli.action.stop('')

      const stop = (): void => abort.abort()
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)

      this.log('')
      this.log(`Routing ${formatRoute(entry)} on ${parentApp} to localhost:${flags.port} (${entry.rules[0].traffic}).`)
      this.log('Waiting for the app to restart with the tunnel; press Ctrl+C to stop.')
      this.log('')

      await runTunnel({
        baseUrl: (app.web_url || `https://${parentApp}.herokuapp.com`).replace(/\/$/, ''),
        secret,
        port: flags.port,
        signal: abort.signal,
        onConnected: () => this.log('Tunnel connected. Matching requests are now served from your machine.'),
        onWaiting: reason => this.log(`Waiting: ${reason}`),
        onRequest: (method, uri, status, ms) => this.log(`${method} ${uri} -> ${status} (${ms}ms)`),
      })
    } catch (error: any) {
      cli.action.stop('')
      abort.abort()
      await this.deactivate(parentApp, branch, registered)
      this.error(`Failed to start local tunnel: ${sanitizeErrorMessage(error)}`)
    }

    this.log('')
    await this.deactivate(parentApp, branch, registered)
  }

  // Stops routing to this machine: matching traffic goes back to staging.
  private async deactivate(parentApp: string, branch: string, registered: boolean): Promise<void> {
    if (!registered) return
    try {
      cli.action.start('Stopping local experiment')
      const config = await readExperimentsConfig(this.heroku, parentApp)
      const experiment = findExperimentByBranch(config, branch)
      if (experiment) {
        experiment.active = false
        await writeExperimentsConfig(this.heroku, parentApp, config)
      }

      cli.action.stop('')
    } catch (error: any) {
      cli.action.stop('✗')
      this.warn(`Could not stop the local experiment. Run: heroku xp:stop --app ${parentApp} --branch ${branch}\n${sanitizeErrorMessage(error)}`)
    }
  }
}
