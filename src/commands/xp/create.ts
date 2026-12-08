import {Command, flags as flagTypes} from '@heroku-cli/command'
import {spawnSync} from 'child_process'
import {cli} from 'cli-ux'
import * as crypto from 'crypto'
import {ExperimentEntry, findExperimentByBranch} from '../../types/experiment'
import {readExperimentsConfig, writeExperimentsConfig} from '../../utils/experiments-config'
import {
  ensureBuildpack,
  findReviewApp,
  getApp,
  getPipelineCoupling,
  getPipelineName,
  isCnbError,
  sanitizeErrorMessage,
  waitForRelease,
} from '../../utils/heroku-api'
import {buildRule, formatRoute, validateRoutingFlags} from '../../utils/routing'

// Bold yellow when the terminal supports color.
const highlight = (text: string): string =>
  process.stdout.isTTY && !process.env.NO_COLOR ? `\u001B[1;33m${text}\u001B[0m` : text

const XP_BUILDPACK_URL = 'https://github.com/heroku-examples/xp/releases/latest/download/xp-buildpack.tgz'

const MAX_EXPERIMENTS = 50

const ROUTE_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

function randomRouteID(): string {
  return Array.from({length: 10}, () => ROUTE_ID_ALPHABET[crypto.randomInt(ROUTE_ID_ALPHABET.length)]).join('')
}

export default class Create extends Command {
  static description = 'Route traffic to a branch\'s review app'

  static examples = [
    `$ heroku xp:create --app my-app-staging --branch feature-xyz`,
    `$ heroku xp:create --app my-app-staging --branch new-ui --weight 10`,
    `$ heroku xp:create --app my-app-staging --branch api-v2 --path /api/v2`,
    `$ heroku xp:create -a my-app-staging -b 1-green --weight 50 --path '/*' --traffic live`,
  ]

  static flags: any = {
    app: flagTypes.app({required: true}),
    remote: flagTypes.remote(),
    branch: flagTypes.string({
      char: 'b',
      description: 'GitHub branch name for the experiment',
      required: true,
    }),
    weight: flagTypes.integer({
      char: 'w',
      description: 'Traffic weight percentage (0-100)',
    }),
    path: flagTypes.string({
      char: 'p',
      description: 'Path-based routing',
    }),
    query: flagTypes.string({
      char: 'q',
      description: 'Query parameter routing (format: key=value)',
    }),
    header: flagTypes.string({
      char: 'H',
      description: 'Header-based routing (format: key=value)',
    }),
    methods: flagTypes.string({
      char: 'm',
      description: 'HTTP methods to route, comma-separated (e.g. GET,POST)',
    }),
    'create-reviewapp': flagTypes.boolean({
      description: 'Create the branch\'s review app without asking if it does not exist',
    }),
    traffic: flagTypes.string({
      char: 't',
      description: 'How traffic reaches the experiment: mirror (staging still responds) or live (the experiment responds)',
      options: ['mirror', 'live'],
    }),
  }

  async run() {
    const {flags} = await this.parse(Create)
    const parentApp = flags.app!
    const branch = flags.branch

    try {
      let {weight, traffic, methods} = flags

      validateRoutingFlags(branch, flags)

      // Resolve (and if needed create) the review app before asking about routing defaults.
      const parentAppData = await getApp(this.heroku, parentApp)
      const experimentAppName = await this.resolveReviewApp(parentApp, parentAppData.id, branch, flags['create-reviewapp'])
      cli.action.stop('')

      const hasRoutingConfig = weight !== undefined || flags.path || flags.query || flags.header || flags.methods || traffic !== undefined

      if (!hasRoutingConfig) {
        this.log('')
        this.log('Default experiment rules:')
        this.log('  methods: GET')
        this.log('  weight: 10')
        this.log('  traffic: mirror')
        this.log('')

        const confirmed = await cli.confirm('Create experiment with these defaults? (y/n)')
        if (!confirmed) {
          this.log('Cancelled. Choose how traffic is routed with flags, for example:')
          this.log('')
          this.log(`  heroku xp:create -a ${parentApp} -b ${branch} --weight 25 --traffic live`)
          this.log(`  heroku xp:create -a ${parentApp} -b ${branch} --path /api/v2 --methods GET,POST`)
          this.log(`  heroku xp:create -a ${parentApp} -b ${branch} --header x-xp=${branch} --traffic live`)
          this.log(`  heroku xp:create -a ${parentApp} -b ${branch} --query xp=${branch} --traffic live`)
          this.log('')
          this.log(`See all options: heroku xp:create --help`)
          return
        }

        weight = 10
        traffic = 'mirror'
        methods = 'GET'
      }

      cli.action.start('Creating experiment')

      const buildpackWarning = await this.ensureXpBuildpack(parentApp)

      const experimentsConfig = await readExperimentsConfig(this.heroku, parentApp)
      experimentsConfig.metrics_user ??= crypto.randomBytes(8).toString('hex')
      experimentsConfig.metrics_secret ??= crypto.randomBytes(24).toString('hex')

      // An experiment is keyed by branch.
      const existingExperiment = findExperimentByBranch(experimentsConfig, branch)
      const isUpdate = Boolean(existingExperiment)
      if (!isUpdate && experimentsConfig.experiments.length >= MAX_EXPERIMENTS) {
        throw new Error(`${parentApp} already has the maximum of ${MAX_EXPERIMENTS} experiments`)
      }

      const experimentApp = await getApp(this.heroku, experimentAppName)

      if (!isUpdate) {
        const ready = await waitForRelease(this.heroku, experimentAppName)
        if (!ready) {
          this.warn(`App may still be booting. Check status with: heroku ps --app ${experimentAppName}`)
        }
      }

      const newExperiment: ExperimentEntry = {
        appID: experimentApp.id,
        routeID: existingExperiment?.routeID ?? randomRouteID(),
        branch,
        url: experimentApp.web_url || '',
        rules: [buildRule({...flags, weight, traffic, methods})],
      }

      if (existingExperiment) {
        const index = experimentsConfig.experiments.indexOf(existingExperiment)
        experimentsConfig.experiments[index] = newExperiment
      } else {
        experimentsConfig.experiments.push(newExperiment)
      }

      await writeExperimentsConfig(this.heroku, parentApp, experimentsConfig)

      cli.action.stop('')

      this.log('')
      this.log(`${isUpdate ? 'Updated' : 'Created'} experiment:`)
      this.log('')

      cli.table([{
        active: `✓ ${newExperiment.rules[0].traffic}`,
        branch: newExperiment.branch,
        route: formatRoute(newExperiment),
      }], {
        active: {header: 'Active', minWidth: 15},
        branch: {header: 'Branch', minWidth: 15},
        route: {header: 'Route', minWidth: 20},
      })

      this.log('')
      this.log(`heroku xp:watch --app ${parentApp}`)
      this.log('')

      if (buildpackWarning) {
        this.log(highlight('!!! ACTION REQUIRED !!!'))
        this.log(highlight(buildpackWarning))
        this.log('')
      }
    } catch (error: any) {
      cli.action.stop('')
      this.error(`Failed to create experiment: ${sanitizeErrorMessage(error)}`)
    }
  }

  private async ensureXpBuildpack(appName: string): Promise<string | undefined> {
    try {
      const added = await ensureBuildpack(
        this.heroku,
        appName,
        XP_BUILDPACK_URL,
        url => url.includes('heroku-examples/xp') || url.includes('dyno-proxy-buildpack'),
      )
      if (added) {
        return `Added the XP buildpack to ${appName}. Rebuild the app (redeploy it, or push an empty commit) for it to take effect.`
      }

      return undefined
    } catch (error: any) {
      if (isCnbError(error)) {
        // CNB apps take their buildpacks from project.toml.
        return [
          `${appName} uses Cloud Native Buildpacks, so XP will not function until the buildpack is added to its project.toml:`,
          '',
          '  # project.toml',
          '  [[io.buildpacks.group]]',
          '  uri = "docker://ghcr.io/heroku-examples/xp"',
          '',
          'Redeploy after modifying project.toml.',
        ].join('\n')
      }

      throw new Error(`Failed to configure buildpacks: ${sanitizeErrorMessage(error)}`)
    }
  }

  // The name of the branch's review app. If it doesn't exist, creates it (autoCreate) or offers to.
  private async resolveReviewApp(parentApp: string, parentAppId: string, branch: string, autoCreate: boolean): Promise<string> {
    const pipelineId = (await getPipelineCoupling(this.heroku, parentAppId))?.pipeline?.id
    if (!pipelineId) {
      throw new Error(`${parentApp} is not in a pipeline. Add it to a pipeline with review apps enabled.`)
    }

    let reviewApp = await findReviewApp(this.heroku, pipelineId, branch)
    if (!reviewApp) {
      cli.action.stop('')
      this.log(`No review app found for branch ${branch}.`)
      const pipelineName = await getPipelineName(this.heroku, pipelineId)
      const command = ['reviewapps:create', '--pipeline', pipelineName, '--branch', branch, '--wait']
      const confirmed = autoCreate || await cli.confirm(`Run \`heroku ${command.join(' ')}\`? (y/n)`)
      if (!confirmed) {
        throw new Error(`No review app for branch ${branch}`)
      }

      const {status} = spawnSync('heroku', command, {stdio: 'inherit'})
      if (status !== 0) {
        throw new Error('heroku reviewapps:create failed')
      }

      cli.action.start('Waiting for review app')
    }

    // A new review app has no app until it is provisioned.
    const maxAttempts = 60 // 5 minutes
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      reviewApp ??= await findReviewApp(this.heroku, pipelineId, branch)
      const name = reviewApp?.app?.name || reviewApp?.app?.id
      if (name) return name

      reviewApp = null
      await new Promise(resolve => setTimeout(resolve, 5000))
    }

    throw new Error(`Timed out waiting for the review app for branch ${branch} to be provisioned`)
  }
}
