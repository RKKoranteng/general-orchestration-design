// Job: Golden Copy
//
// Daily: restores each database's latest backup to a masked golden copy, so a breach
// only needs a thin clone of it.
//
// Uses the same agent and credentials as tune.Jenkinsfile.
pipeline {
    agent any

    triggers { cron('H 3 * * *') }

    options {
        disableConcurrentBuilds()
        buildDiscarder(logRotator(numToKeepStr: '60'))
    }

    stages {
        stage('Install') {
            steps { powershell 'Set-Location pipeline; npm ci --no-fund; exit $LASTEXITCODE' }
        }

        stage('Refresh') {
            steps {
                script {
                    def databases = powershell(returnStdout: true, script: 'node pipeline/shadow.js goldens; exit $LASTEXITCODE').trim()
                    for (line in databases.readLines()) {
                        def parts = line.trim().split('\\|')
                        // One failed restore must not stop the others.
                        catchError(buildResult: 'FAILURE', stageResult: 'FAILURE') {
                            withCredentials([
                                sshUserPrivateKey(credentialsId: 'vm-ssh-key', keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER'),
                                string(credentialsId: 'shadow-db-owner-password', variable: 'DB_OWNER_PASSWORD'),
                                sshUserPrivateKey(credentialsId: parts[2], keyFileVariable: 'BACKUP_KEY')
                            ]) {
                                withEnv(["GOLDEN_SERVER=${parts[0]}", "GOLDEN_DATABASE=${parts[1]}"]) {
                                    powershell 'node pipeline/shadow.js golden --server $env:GOLDEN_SERVER --database $env:GOLDEN_DATABASE; exit $LASTEXITCODE'
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    post {
        // Add your email or chat step here to be told about failures.
        failure { echo 'A golden copy was not refreshed. Tuning stops once it is older than clone.golden_copy.max_age_hours.' }
    }
}
