/**
 * Battery Check Notification Service
 * 
 * This script sends FCM notifications to users who have not checked their lock's 
 * battery level in the last 30 days. It runs weekly and tracks campaign effectiveness.
 * 
 * Dependencies:
 * - aws-sdk: For DynamoDB access
 * - pg: For PostgreSQL database operations
 * - firebase-admin: For sending FCM notifications
 * 
 * Environment Variables Required:
 * - AWS_REGION: AWS region for DynamoDB
 * - FIREBASE_PROJECT_ID: Firebase project ID
 * - FIREBASE_CLIENT_EMAIL: Firebase service account email
 * - FIREBASE_PRIVATE_KEY: Firebase service account private key
 * - PG_HOST: PostgreSQL host
 * - PG_PORT: PostgreSQL port (default: 5432)
 * - PG_DATABASE: PostgreSQL database name
 * - PG_USER: PostgreSQL username
 * - PG_PASSWORD: PostgreSQL password
 */

const AWS = require('aws-sdk');
const { Client } = require('pg');
const admin = require('firebase-admin');
const crypto = require('crypto');

// Initialize AWS DynamoDB client
const dynamodb = new AWS.DynamoDB.DocumentClient({
  region: process.env.AWS_REGION || 'us-east-1'
});

// Initialize Firebase Admin SDK for FCM notifications
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
  })
});

// Initialize PostgreSQL client
const pgClient = new Client({
  host: process.env.PG_HOST,
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE,
  user: process.env.PG_USER,
  password: process.env.PG_PASSWORD
});

/**
 * Battery Notification Service Class
 * Handles the weekly battery check reminder campaign
 */
class BatteryNotificationService {
  constructor() {
    // Threshold for considering a battery check as stale (30 days)
    this.THRESHOLD_DAYS = 30;
    // Generate unique campaign ID for this execution
    this.campaignId = this.generateCampaignId();
  }

  /**
   * Generates a unique campaign ID based on current year and ISO week number
   * Format: battery_check_YYYY_WXX
   * 
   * @returns {string} Campaign ID
   */
  generateCampaignId() {
    const date = new Date();
    const weekNumber = this.getWeekNumber(date);
    return `battery_check_${date.getFullYear()}_W${weekNumber}`;
  }

  /**
   * Calculates ISO week number for a given date
   * 
   * @param {Date} date - Date to calculate week number for
   * @returns {number} ISO week number (1-53)
   */
  getWeekNumber(date) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  }

  /**
   * Fetches locks from DynamoDB where battery was not checked in last 30 days
   * Queries the 'locks' table and filters based on battery_last_checked timestamp
   * 
   * @returns {Promise<Array>} Array of lock objects with stale battery checks
   * @throws {Error} If DynamoDB scan fails
   */
  async getStaleLocksFromDynamoDB() {
    const thirtyDaysAgo = Date.now() - (this.THRESHOLD_DAYS * 24 * 60 * 60 * 1000);
    
    const params = {
      TableName: 'locks',
      FilterExpression: 'battery_last_checked < :threshold OR attribute_not_exists(battery_last_checked)',
      ExpressionAttributeValues: {
        ':threshold': thirtyDaysAgo
      }
    };

    try {
      const result = await dynamodb.scan(params).promise();
      console.log(`Found ${result.Items.length} locks with stale battery checks`);
      return result.Items;
    } catch (error) {
      console.error('Error fetching locks from DynamoDB:', error);
      throw error;
    }
  }

  /**
   * Fetches user mappings from PostgreSQL for given lock IDs
   * Retrieves user_id and fcm_id for each lock from lock_user_mapping table
   * 
   * @param {Array<string>} lockIds - Array of lock IDs to fetch mappings for
   * @returns {Promise<Array>} Array of user mapping objects
   * @throws {Error} If PostgreSQL query fails
   */
  async getUserMappingsFromPostgres(lockIds) {
    if (lockIds.length === 0) return [];

    const query = `
      SELECT lock_id, user_id, fcm_id 
      FROM lock_user_mapping 
      WHERE lock_id = ANY($1) AND fcm_id IS NOT NULL
    `;

    try {
      const result = await pgClient.query(query, [lockIds]);
      console.log(`Found ${result.rows.length} user mappings`);
      return result.rows;
    } catch (error) {
      console.error('Error fetching user mappings from Postgres:', error);
      throw error;
    }
  }

  /**
   * Initializes campaign metrics in the notification_campaigns table
   * Creates a new campaign record with initial values
   * 
   * @param {number} totalNotifications - Total number of notifications to be sent
   * @throws {Error} If database insertion fails
   */
  async initializeCampaignMetrics(totalNotifications) {
    const query = `
      INSERT INTO notification_campaigns 
      (campaign_id, campaign_type, scheduled_at, total_sent, total_clicked, total_battery_checks_after)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (campaign_id) DO NOTHING
    `;

    try {
      await pgClient.query(query, [
        this.campaignId,
        'battery_check_reminder',
        new Date(),
        totalNotifications,
        0,
        0
      ]);
    } catch (error) {
      console.error('Error initializing campaign metrics:', error);
      throw error;
    }
  }

  /**
   * Creates a tracking record for individual notification
   * Stores notification details for later click and effectiveness tracking
   * 
   * @param {string} userId - User ID receiving the notification
   * @param {string} lockId - Lock ID associated with the notification
   * @param {string} fcmId - FCM token for push notification delivery
   * @returns {Promise<string>} Unique notification ID
   * @throws {Error} If database insertion fails
   */
  async trackNotification(userId, lockId, fcmId) {
    const notificationId = crypto.randomUUID();
    const query = `
      INSERT INTO notification_tracking 
      (notification_id, campaign_id, user_id, lock_id, fcm_id, sent_at, clicked, battery_checked)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;

    try {
      await pgClient.query(query, [
        notificationId,
        this.campaignId,
        userId,
        lockId,
        fcmId,
        new Date(),
        false,
        false
      ]);
      return notificationId;
    } catch (error) {
      console.error('Error tracking notification:', error);
      throw error;
    }
  }

  /**
   * Sends FCM push notification to user's device
   * Includes notification metadata for tracking clicks and actions
   * 
   * @param {string} fcmId - FCM token for the target device
   * @param {string} lockId - Lock ID for context
   * @param {string} notificationId - Unique notification ID for tracking
   * @returns {Promise<Object>} Result object with success status and message ID or error
   */
  async sendFCMNotification(fcmId, lockId, notificationId) {
    const message = {
      token: fcmId,
      notification: {
        title: 'Battery Check Reminder',
        body: 'It has been over a month since your lock battery was checked. Tap to check now.'
      },
      data: {
        type: 'battery_check_reminder',
        lock_id: lockId,
        campaign_id: this.campaignId,
        notification_id: notificationId,
        click_action: 'BATTERY_CHECK'
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'battery_reminders',
          priority: 'high'
        }
      },
      apns: {
        headers: {
          'apns-priority': '10'
        },
        payload: {
          aps: {
            category: 'BATTERY_CHECK'
          }
        }
      }
    };

    try {
      const response = await admin.messaging().send(message);
      console.log(`Notification sent successfully to ${fcmId}:`, response);
      return { success: true, messageId: response };
    } catch (error) {
      console.error(`Error sending notification to ${fcmId}:`, error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Main execution method for the battery notification campaign
   * Orchestrates the entire notification sending process:
   * 1. Fetches stale locks from DynamoDB
   * 2. Gets user mappings from PostgreSQL
   * 3. Initializes campaign metrics
   * 4. Sends notifications to all affected users
   * 5. Tracks results and errors
   * 
   * @returns {Promise<Object>} Execution results with success/failure counts
   * @throws {Error} If critical failure occurs during execution
   */
  async execute() {
    console.log(`\n=== Starting Battery Check Notification Campaign ===`);
    console.log(`Campaign ID: ${this.campaignId}`);
    console.log(`Timestamp: ${new Date().toISOString()}\n`);

    try {
      // Connect to PostgreSQL database
      await pgClient.connect();
      console.log('Connected to PostgreSQL');

      // Fetch locks with stale battery checks from DynamoDB
      const staleLocks = await this.getStaleLocksFromDynamoDB();
      
      if (staleLocks.length === 0) {
        console.log('No locks found with stale battery checks. Exiting.');
        return;
      }

      // Extract lock IDs and fetch corresponding user mappings
      const lockIds = staleLocks.map(lock => lock.lock_id || lock.id);
      const userMappings = await this.getUserMappingsFromPostgres(lockIds);

      if (userMappings.length === 0) {
        console.log('No user mappings found for stale locks. Exiting.');
        return;
      }

      // Initialize campaign tracking in database
      await this.initializeCampaignMetrics(userMappings.length);

      // Track execution results
      const results = {
        total: userMappings.length,
        success: 0,
        failed: 0,
        errors: []
      };

      // Send notification to each user
      for (const mapping of userMappings) {
        const { user_id, lock_id, fcm_id } = mapping;

        try {
          // Create tracking record for this notification
          const notificationId = await this.trackNotification(user_id, lock_id, fcm_id);

          // Send FCM notification
          const sendResult = await this.sendFCMNotification(fcm_id, lock_id, notificationId);

          if (sendResult.success) {
            results.success++;
          } else {
            results.failed++;
            results.errors.push({
              user_id,
              lock_id,
              error: sendResult.error
            });
          }

          // Rate limiting: wait 100ms between notifications to avoid overwhelming FCM
          await new Promise(resolve => setTimeout(resolve, 100));
        } catch (error) {
          results.failed++;
          results.errors.push({
            user_id,
            lock_id,
            error: error.message
          });
        }
      }

      // Log execution summary
      console.log('\n=== Campaign Execution Complete ===');
      console.log(`Total notifications attempted: ${results.total}`);
      console.log(`Successfully sent: ${results.success}`);
      console.log(`Failed: ${results.failed}`);
      
      if (results.errors.length > 0) {
        console.log('\nErrors encountered:');
        results.errors.forEach(err => {
          console.log(`  - User ${err.user_id}, Lock ${err.lock_id}: ${err.error}`);
        });
      }

      return results;
    } catch (error) {
      console.error('Fatal error during campaign execution:', error);
      throw error;
    } finally {
      // Always close database connection
      await pgClient.end();
      console.log('PostgreSQL connection closed');
    }
  }
}

/**
 * Database Schema for Notification Tracking
 * 
 * Tables:
 * - notification_campaigns: Stores campaign-level metrics
 * - notification_tracking: Stores individual notification details
 * 
 * Functions:
 * - record_notification_click: Called when user clicks notification
 * - record_battery_check: Called when user checks battery level
 */
const TRACKING_SCHEMA = `
-- Campaign-level tracking table
CREATE TABLE IF NOT EXISTS notification_campaigns (
  campaign_id VARCHAR(100) PRIMARY KEY,
  campaign_type VARCHAR(50) NOT NULL,
  scheduled_at TIMESTAMP NOT NULL,
  total_sent INTEGER DEFAULT 0,
  total_clicked INTEGER DEFAULT 0,
  total_battery_checks_after INTEGER DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Individual notification tracking table
CREATE TABLE IF NOT EXISTS notification_tracking (
  notification_id UUID PRIMARY KEY,
  campaign_id VARCHAR(100) REFERENCES notification_campaigns(campaign_id),
  user_id VARCHAR(100) NOT NULL,
  lock_id VARCHAR(100) NOT NULL,
  fcm_id VARCHAR(255) NOT NULL,
  sent_at TIMESTAMP NOT NULL,
  clicked BOOLEAN DEFAULT FALSE,
  clicked_at TIMESTAMP,
  battery_checked BOOLEAN DEFAULT FALSE,
  battery_checked_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Performance indexes
CREATE INDEX IF NOT EXISTS idx_notification_tracking_campaign ON notification_tracking(campaign_id);
CREATE INDEX IF NOT EXISTS idx_notification_tracking_user ON notification_tracking(user_id);
CREATE INDEX IF NOT EXISTS idx_notification_tracking_lock ON notification_tracking(lock_id);
CREATE INDEX IF NOT EXISTS idx_notification_tracking_sent_at ON notification_tracking(sent_at);

-- Function to record when user clicks on notification
-- Call this from your mobile app when notification is tapped
-- Usage: SELECT record_notification_click('notification-uuid-here');
CREATE OR REPLACE FUNCTION record_notification_click(p_notification_id UUID)
RETURNS VOID AS $$
BEGIN
  -- Update individual notification record
  UPDATE notification_tracking 
  SET clicked = TRUE, clicked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
  WHERE notification_id = p_notification_id AND clicked = FALSE;
  
  -- Increment campaign-level click counter
  UPDATE notification_campaigns 
  SET total_clicked = total_clicked + 1, updated_at = CURRENT_TIMESTAMP
  WHERE campaign_id = (
    SELECT campaign_id FROM notification_tracking WHERE notification_id = p_notification_id
  );
END;
$$ LANGUAGE plpgsql;

-- Function to record when user checks battery level
-- Call this from your battery check API endpoint
-- Usage: SELECT record_battery_check('user123', 'lock456');
CREATE OR REPLACE FUNCTION record_battery_check(p_user_id VARCHAR, p_lock_id VARCHAR)
RETURNS VOID AS $$
BEGIN
  -- Mark notification as resulting in battery check
  -- Only updates notifications sent in last 7 days to attribute correctly
  UPDATE notification_tracking 
  SET battery_checked = TRUE, battery_checked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
  WHERE user_id = p_user_id 
    AND lock_id = p_lock_id 
    AND battery_checked = FALSE
    AND sent_at > CURRENT_TIMESTAMP - INTERVAL '7 days';
  
  -- Update campaign-level effectiveness counter
  UPDATE notification_campaigns nc
  SET total_battery_checks_after = (
    SELECT COUNT(*) 
    FROM notification_tracking nt 
    WHERE nt.campaign_id = nc.campaign_id AND nt.battery_checked = TRUE
  ), updated_at = CURRENT_TIMESTAMP
  WHERE campaign_id IN (
    SELECT DISTINCT campaign_id 
    FROM notification_tracking 
    WHERE user_id = p_user_id AND lock_id = p_lock_id
  );
END;
$$ LANGUAGE plpgsql;
`;

// Script execution entry point
if (require.main === module) {
  const service = new BatteryNotificationService();
  service.execute()
    .then(results => {
      console.log('\nScript completed successfully');
      process.exit(0);
    })
    .catch(error => {
      console.error('\nScript failed:', error);
      process.exit(1);
    });
}

module.exports = BatteryNotificationService;