// Job: SLO Monitor
//
// Every 5 minutes, for each database: checks queries against their SLOs and starts a
// tuning run for each confirmed breach. Then follows approved fixes: deploys them,
// checks production, and rolls back any that didn't help. Also removes expired servers.
//
// Credentials, with the IDs given in the database's file:
//   monitor.credentials                    Username with password
//   delivery.credentials                   Secret text, a GitHub token
//   postgres-<environment>-owner-password  Secret text, used only to roll back
pipeline {
    agent any

    triggers { cron('H/5 * * * *') }

    options {
        disableConcurrentBuilds()
        buildDiscarder(logRotator(numToKeepStr: '500'))
    }

    environment {
        // Names of the Jenkins jobs that run tune.Jenkinsfile and the schema deployment.
        TUNING_JOB = 'Query Tuning'
        DEPLOY_JOB = 'Deploy PostgreSQL Schema'
    }

    stages {
        stage('Install') {
            steps { powershell 'Set-Location pipeline; npm ci --no-fund; exit $LASTEXITCODE' }
        }

        stage('Check SLOs') {
            steps {
                script {
                    def databases = powershell(returnStdout: true, script: 'node pipeline/monitor.js list; exit $LASTEXITCODE').trim()
                    for (line in databases.readLines()) {
                        def parts = line.trim().split('\\|')
                        // One unreachable database must not stop the others being checked.
                        catchError(buildResult: 'UNSTABLE', stageResult: 'UNSTABLE') {
                            withCredentials([usernamePassword(credentialsId: parts[2], usernameVariable: 'DB_USER', passwordVariable: 'DB_PASSWORD')]) {
                                withEnv(["SLO_SERVER=${parts[0]}", "SLO_DATABASE=${parts[1]}"]) {
                                    def found = powershell(returnStdout: true, script: 'node pipeline/monitor.js check --server $env:SLO_SERVER --database $env:SLO_DATABASE; exit $LASTEXITCODE').trim()
                                    for (row in found.readLines()) {
                                        def breach = row.trim().split('\\|')
                                        if (breach[0] != 'START') { continue }
                                        build job: env.TUNING_JOB, wait: false, parameters: [
                                            string(name: 'DB_SERVER', value: breach[1]),
                                            string(name: 'DB_NAME', value: breach[2]),
                                            string(name: 'FINGERPRINT', value: breach[3]),
                                            string(name: 'BREACH_AT', value: breach[4]),
                                            string(name: 'MEAN_MS', value: breach[5])
                                        ]
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        stage('Follow fixes') {
            steps {
                script {
                    def databases = powershell(returnStdout: true, script: 'node pipeline/monitor.js list; exit $LASTEXITCODE').trim()
                    for (line in databases.readLines()) {
                        def parts = line.trim().split('\\|')
                        if (parts.size() < 4) { continue } // delivery isn't set up
                        catchError(buildResult: 'UNSTABLE', stageResult: 'UNSTABLE') {
                            withCredentials([
                                usernamePassword(credentialsId: parts[2], usernameVariable: 'DB_USER', passwordVariable: 'DB_PASSWORD'),
                                string(credentialsId: parts[3], variable: 'GITHUB_TOKEN')
                            ]) {
                                withEnv(["SLO_SERVER=${parts[0]}", "SLO_DATABASE=${parts[1]}"]) {
                                    def steps = powershell(returnStdout: true, script: 'node pipeline/deliver.js step --server $env:SLO_SERVER --database $env:SLO_DATABASE; exit $LASTEXITCODE').trim()
                                    for (row in steps.readLines()) {
                                        def action = row.trim().split('\\|')
                                        withEnv(["DELIVERY_ID=${action[1]}"]) {
                                            if (action[0] == 'DEPLOY') {
                                                build job: env.DEPLOY_JOB, wait: false, parameters: [string(name: 'ENVIRONMENT', value: action[2])]
                                                powershell 'node pipeline/deliver.js deploying --id $env:DELIVERY_ID; exit $LASTEXITCODE'
                                            } else if (action[0] == 'ROLLBACK') {
                                                withCredentials([string(credentialsId: "postgres-${action[2]}-owner-password", variable: 'DB_OWNER_PASSWORD')]) {
                                                    powershell 'node pipeline/deliver.js rollback --id $env:DELIVERY_ID; exit $LASTEXITCODE'
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    post {
        always { powershell 'node pipeline/shadow.js cleanup; exit $LASTEXITCODE' }
    }
}
